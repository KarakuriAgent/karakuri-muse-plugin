# /// script
# requires-python = ">=3.12,<3.15"
# dependencies = [
#   "musegadget @ https://github.com/facebookincubator/muse-gadget-sdk/archive/dfff3ea5e2b97b493b0b6495cb290dd2221662ed.tar.gz#subdirectory=linux&sha256=e83e05cb5cf1a9880e4437a9ab10ddc5f78fd3bce8f9ab5ab78c4220d8595a11",
# ]
# ///
"""Muse との接続を持ち、標準入出力（1 行 1 JSON）で中継する子プロセス。

  → {"id":1,"op":"chat","session":"<uuid>","text":"…","images":[{"mime_type":"image/jpeg","data_base64":"…"}],"hold_s":900}   images は省ける（合わせて 2 MiB まで）。session が null ならメインチャット。hold_s はつながるのを待つ長さ（省くと 0）
  → {"id":1,"op":"cancel"}                      待つのをやめる（Muse の作業は止まらない）
  ← {"id":1,"event":"waiting"}                  Muse が起きるのを待っている（まだ送っていない）
  ← {"id":1,"event":"sending"}                  送り始める。これより前に落ちたら、送っていない
  ← {"id":1,"event":"ack"}                      Muse が受け付けた
  ← {"id":1,"event":"delta","text":"…"}         返事の続き
  ← {"id":1,"event":"done","text":"…","rewritten":false}
  ← {"id":1,"event":"error","sent":"no"|"unknown"|"yes","error":"…"}
  ← {"event":"state","state":"unpaired"|"connecting"|"asleep"|"connected"|"error","muse":"…"}

asleep は、Muse の VM に届かないとき（休んでいる）。SDK が起こす要求を送り、つなぎ直しを続ける。
  → {"op":"watch","chats":[null,"<uuid>"]}      Muse が自分から言ったことを見張る（null はメインチャット）。もう一度送ると見直す
  ← {"event":"spoken","chat":null,"last":123,"items":[{"seq":120,"id":"…","text":"…"}],
     "odd":[{"seq":121,"id":"…","type":"…","at":0,"shape":{…},"data":{…}}],"users":[{"seq":119,"id":"…","text":"…"}]}   text が空なら、文字がなくて出せないもの。odd は対応していない型のもの。shape は控え用の形だけ、data は届いたまま。users は持ち主の発言
     ほかに "live":[…]（形は odd と同じで seq は 0）。履歴に残らず、受信にだけ流れた知らないもの
  → {"id":2,"op":"image","path":"workspace/…"}   Muse の中の画像を読む
  ← {"id":2,"event":"image","url":"data:image/…"}   読めなければ url がなく、error に理由
  → {"id":3,"op":"file","path":"workspace/…"}   Muse の中のファイルを読む
  ← {"id":3,"event":"file","data":"<base64>"}   読めなければ data がなく、error に理由

rewritten は、流した delta をつないだものと全文が食い違うとき true。
  → {"op":"commands","commands":{"karakuri.…":{…}}}   Muse に見せるコマンド。最初の 1 回を待ってからつなぐ。変わったら、返事の途中を避けてつなぎ直す
  ← {"event":"registered","ok":true}            Muse が登録を受け付けた。false なら断られたか、大きすぎる
  → {"id":3,"op":"measure","commands":{…}}      登録のメッセージ全体の大きさを測る（登録はしない）
  ← {"id":3,"event":"measured","bytes":1234,"limit":262144}
  ← {"event":"command","call":"…","name":"karakuri.…","params":{…}}   Muse がコマンドを呼んだ
  → {"op":"answer","call":"…","ok":true,"payload":{…}}                 失敗なら ok が false で、error に理由

標準入力が閉じたら終わる。記録は標準エラーに出し、本文とトークンは書かない。
"""
from __future__ import annotations

import asyncio
import base64
import concurrent.futures
import contextvars
import fcntl
import hashlib
import json
import logging
import os
import re
import sys
import time
import uuid
from urllib.parse import quote

# SDK の版は固定してあるので、返事を見分ける内部の部品もそのまま使う（send_and_wait は全文がそろうまで返さない）
from musegadget import __version__, config, identity, tls
from musegadget.link_client import (
    MAX_CONTROL_MESSAGE_BYTES, DeviceDescription, Header, HttpStreamError, LinkSession, Outcome, acknowledgement, check_image, encode_message,
)
from musegadget.muse_turn import _ACTIVITY_CODES, _TERMINAL_TASK_STATUSES, MuseTurn, _acknowledged_message_ids, _bare_message_id, _strip_controls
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
HISTORY_LIMIT = 30
NOT_READY_MS = 10 * 60_000
SEND_SKEW_MS = 60_000  # Muse と Mac の時計のずれ
REWATCH_S = (5, 300)
MAX_WATCH = 8
COMMAND_WAIT_S = 90
FIRST_COMMANDS_S = 5
MAX_IMAGE = 1_450_000  # karakuri のカードに入る大きさ（base64 で 200 万文字）
MAX_LINE = 4 * 1024 * 1024  # 標準入力の 1 行。合わせて 2 MiB の画像が base64 で入る大きさ
MAX_FILE = 350 * 1024 * 1024  # これを超えると、base64 の 1 行が親（Node）の文字列の限界を超えて、サーバーごと落ちる
READ_IDLE_S = 60  # ファイルの続きが、これだけ来なければ止まったとみなす


class ChatError(Exception):
    def __init__(self, sent: str, message: str) -> None:
        super().__init__(message)
        self.sent = sent


def send(session, chat_id: str | None, text: str, images: list[tuple[bytes, str]]):
    if not images:
        return session.send_chat(text, chat_id)
    if len(images) == 1:
        return session.send_image(*images[0], chat_id, message=text)
    # send_image は 1 枚ずつなので、同じ形の要求に並べる
    items = [{"type": "image", "mime_type": mime, "data_base64": base64.b64encode(data).decode()} for data, mime in images]
    body = {"message": text, "output_modality": "text", "device_id": session._device.node_id, "items": [{"type": "text", "text": text}, *items]}
    return session._post_chat({**body, "session_id": chat_id} if chat_id else body)


async def chat(session, chat_id: str | None, text: str, on_ack, on_delta, images: list[tuple[bytes, str]], streamed: set | None = None) -> dict:
    """1 通送り、返事を届いた分から on_delta に渡す。送り直しはしない。

    on_ack には、Muse が付けた発言の番号を渡す。返事を終えられたら、流した返事の番号を streamed に入れる
    """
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
        sending = asyncio.ensure_future(send(session, chat_id, text, images))
        await asyncio.wait({sending}, timeout=ACK_WAIT_S)
        if not sending.done():
            raise ChatError("unknown", "Muse が受け付けたか分かりません（時間切れ）")
        if sending.exception() is not None:
            raise ChatError("unknown", f"送っている途中で失敗しました（{type(sending.exception()).__name__}）")
        result = sending.result()
        if not result.get("ok"):
            raise ChatError("no", f"Muse が断りました（HTTP {result.get('status')}）")
        try:
            ids = {i for i in map(_bare_message_id, _acknowledged_message_ids(acknowledgement(result))) if i}
        except ValueError:
            ids = set()
        on_ack(ids)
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
            raw = _reply_text(turn)
            ended = turn.settled(now) or (raw and turn.complete(now))
            full = visible(raw, bool(ended))
            if len(full) > len(sent) and full.startswith(sent):
                on_delta(full[len(sent):])
                sent = full
            if ended:
                if streamed is not None:
                    streamed.update(i for i in map(_bare_message_id, turn.replies) if i)
                # 目印だけに書き直されたときは、流した分をそのまま返事とする
                return {"text": full or sent, "rewritten": bool(full) and full != sent}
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


KIND_KEYS = ("type", "kind", "mime_type", "message_kind", "visibility", "event_name", "role")
KIND = re.compile(r"[A-Za-z][A-Za-z0-9_./+-]{0,59}")
NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_.-]{0,59}")
MAX_SHAPE = 3_000
# 中身のある一覧か辞書がこの名前で付いていたら、選択肢や確認とみなす。型を持たないことがあるので、名前で見る
ASKING = re.compile(r"choice|option|button|action|confirm|approv|dialog|suggest|quick_repl", re.I)
# 見直す合図にしない出来事。続けて何度も来るものと、持ち主の発言
QUIET = ("delta.message_start", "delta.text_append", "agent.status", "task.status", "message.user")


def shape(v, depth: int = 6):
    """データの形だけを取り出す。値は、型の名前のほかは種類（str・num など）に置き換える"""
    if isinstance(v, dict):
        if not depth:
            return "dict"
        return {(k if isinstance(k, str) and NAME.fullmatch(k) else "?"):
                x if k in KIND_KEYS and isinstance(x, str) and KIND.fullmatch(x) else shape(x, depth - 1)
                for k, x in list(v.items())[:40]}
    if isinstance(v, list):
        return [shape(v[0], depth - 1)] if v and depth else "list"
    return "null" if v is None else "bool" if isinstance(v, bool) else "num" if isinstance(v, (int, float)) else "str"


def small_shape(v):
    return next((s for d in range(6, 0, -1) if len(json.dumps(s := shape(v, d))) <= MAX_SHAPE), "dict")


def attached(v, depth: int = 6) -> str | None:
    """文字のほかに付いているものの型。履歴の行と payload の直下の type は、発言そのものの型なので見ない"""
    if not depth or not isinstance(v, (dict, list)):
        return None
    for k, x in v.items() if isinstance(v, dict) else enumerate(v):
        if k == "metadata" or not isinstance(x, (dict, list)):
            continue
        if isinstance(x, dict) and k != "payload":
            for key in ("mime_type", "type", "kind"):
                t = x.get(key)
                if isinstance(t, str) and KIND.fullmatch(t) and t not in ("message", "markdown") and "text" not in t:
                    return t
        if found := attached(x, depth - 1):
            return found
    return None


def asking(v, depth: int = 6) -> str | None:
    """選択肢や確認らしい項目の名前。metadata の中も見る"""
    if not depth or not isinstance(v, (dict, list)):
        return None
    for k, x in v.items() if isinstance(v, dict) else enumerate(v):
        if x and isinstance(x, (dict, list)):
            if k == "display_tag":  # ほかの Muse とのやりとりに付く札
                continue
            if isinstance(k, str) and NAME.fullmatch(k) and ASKING.search(k):
                return k
            if found := asking(x, depth - 1):
                return found
    return None


TEXT_EVENTS = ("delta.message_start", "delta.text_append", "delta.message_done", "message.user", "message.assistant")
STATUS_EVENTS = ("agent.status", "task.status")
KNOWN_STATUS = _ACTIVITY_CODES | _TERMINAL_TASK_STATUSES | {"queued", "pending", "pending_init", "created", "started", "running", "in_progress", "active"}
BEATS = ("ping", "pong", "heartbeat", "keepalive", "keep_alive")
MAX_STRAYS = 500


def stray(e: dict) -> str | None:
    """受信に流れてきたもののうち、知らないものの型。知っているものなら None"""
    def safe(v) -> str:
        return v if isinstance(v, str) and KIND.fullmatch(v) else "?"

    if e.get("type") != "event":
        return None if e.get("type") in BEATS else f"stream:{safe(e.get('type'))}"
    name, payload = e.get("event"), e.get("payload")
    if name in STATUS_EVENTS:
        p = payload if isinstance(payload, dict) else {}
        odd = [v for v in (p.get("activity_code"), p.get("status")) if v is not None and v not in KNOWN_STATUS]
        return f"{name}:{safe(odd[0])}" if odd else f"{name}+{found}" if (found := asking(payload)) else None
    if name in TEXT_EVENTS:
        found = None if name == "message.user" else attached(payload) or asking(payload)
        return f"{name}+{found}" if found else None
    return safe(name)


def image_type(data: bytes) -> str | None:
    """中身の先頭で見分ける。申告された型は使わない"""
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    return "image/webp" if data[:4] == b"RIFF" and data[8:12] == b"WEBP" else None


MARK = "[[hatch_widget:"


def visible(text: str, whole: bool = True) -> str:
    """選択肢などの場所を示す Muse の中の目印を除く。whole でなければ、目印になりうる書きかけの末尾も待つ"""
    text = re.sub(r"\s*\[\[hatch_widget:[^\]\n]*\]\]", "", text)
    if not whole:
        line = text.rfind("\n") + 1
        at = text.rfind(MARK, line)
        if at < 0:
            at = next((len(text) - n for n in range(len(MARK) - 1, 0, -1) if text.endswith(MARK[:n])), len(text))
        text = text[:at]
    return text.rstrip()


def users(events: list) -> list[dict]:
    """持ち主の発言。選択肢に答えたかを見分けるのに使う"""
    return [{"seq": e["seq"], "id": _bare_message_id(e.get("message_id")), "text": e["display_text"] if isinstance(e.get("display_text"), str) else ""}
            for e in events if isinstance(e, dict) and e.get("role") == "user" and type(e.get("seq")) is int]


def _event_id(e: dict) -> str | None:
    p = e.get("payload")
    return _bare_message_id(e.get("message_id")) or (_bare_message_id(p.get("message_id")) if isinstance(p, dict) else None)


def unseen(strays: list[tuple[str, dict]], events: list, odd: list[dict]) -> list[dict]:
    """履歴からも出るものを除いた、受信にだけ流れたもの"""
    rows = {(e.get("event_name"), i) for e in events if isinstance(e, dict) and (i := _event_id(e))}
    shown = {_bare_message_id(o["id"]) for o in odd}
    out = []
    for kind, e in strays:
        i = _event_id(e)
        if i and (i in shown if e.get("event") in TEXT_EVENTS else (e.get("event"), i) in rows):
            continue
        at, text = e.get("occurred_at_ms"), json.dumps(e)
        out.append({"seq": 0, "id": "live:" + hashlib.sha256(text.encode()).hexdigest()[:16], "type": kind,
                    "at": at if type(at) in (int, float) else time.time() * 1000, "shape": small_shape(e), "data": e, "message": i})
    return out


# SDK は type が event でないものを黙って落とす。見張りの受信でだけ、落とす前に受け取る
_dropped: contextvars.ContextVar = contextvars.ContextVar("dropped", default=None)
_sdk_chat_event = LinkSession._chat_event


def _chat_event(line: bytes) -> dict | None:
    event = _sdk_chat_event(line)
    if event is None and (take := _dropped.get()) and line.strip():
        try:
            other = json.loads(line)
        except (ValueError, RecursionError):
            other = {"type": "malformed", "line": line.decode("utf-8", "replace")}
        take(other if isinstance(other, dict) else {"type": "not-object", "value": other})
    return event


LinkSession._chat_event = staticmethod(_chat_event)


def spoken(events: list, now_ms: float, hold: set | frozenset = frozenset(), sending_since: float | None = None) -> tuple[list[dict], int, list[dict]]:
    """履歴から、出す発言と、対応していない型のものを選ぶ。

    出す発言は、Muse が自分から言ったこと、持ち主の発言（user）、持ち主の発言への返事（to にその発言の番号）。
    karakuri から送ったものかは、親が見分ける。Muse アプリで書いた発言には app を付ける。
    アプリで書いた発言には client_app_id が付き、karakuri から送ったものにはない（2026-12-30 に実物で確かめた）。
    その返事にも app を付ける。本文が空の item は、文字がなくて出せないもの。
    hold は、karakuri から送って返事を待っている発言。返事が終わるまで、その手前までを見たことにする。
    sending_since は、karakuri から送って、Muse がまだ受け付けていない発言を送り始めた時刻。
    その頃より後の持ち主の発言は、どちらから送ったものか分からないので、その手前で止める。

    自分から言ったものは、返信先（reply_to_message_id）が実行の番号と同じになる。
    話しかけられての返事は、返信先が空で、実行の番号が持ち主の発言と結び付く（2026-12-23 に実物で確かめた）。
    まだ書き終わっていないものがあれば、その手前までを見たことにする。
    """
    rows = sorted((e for e in events if isinstance(e, dict) and type(e.get("seq")) is int), key=lambda e: e["seq"])
    asked, items, odd, last = set(), [], [], 0
    owner: dict[str, str] = {}  # 実行の番号か発言の番号 → 持ち主の発言の番号
    apps: set[str] = set()      # Muse アプリで書いた持ち主の発言の番号

    def part(e, key) -> dict:
        v = e.get(key)
        return v if isinstance(v, dict) else {}

    for e in rows:
        if e.get("role") == "user":
            run = part(part(e, "payload"), "metadata").get("root_message_execution_id")
            asked |= {_bare_message_id(e.get("message_id")), _bare_message_id(run)}
            if uid := _bare_message_id(e.get("message_id")):
                owner[uid] = uid
                if part(part(e, "payload"), "metadata").get("client_app_id"):
                    apps.add(uid)
                if r := _bare_message_id(run):
                    owner.setdefault(r, uid)
    def keep(e, kind: str) -> None:
        at, mid = e.get("occurred_at_ms"), e.get("message_id")
        odd.append({"seq": e["seq"], "id": mid[:200] if isinstance(mid, str) else "", "type": kind,
                    "at": at if type(at) in (int, float) else None, "shape": small_shape(e), "data": e})

    for e in rows:
        name = e.get("event_name")
        if e.get("role") == "user":
            uid = _bare_message_id(e.get("message_id"))
            run = _bare_message_id(part(part(e, "payload"), "metadata").get("root_message_execution_id"))
            at = e.get("occurred_at_ms")
            if (uid and uid in hold) or (run and run in hold):
                break
            if sending_since is not None and (type(at) not in (int, float) or at >= sending_since - SEND_SKEW_MS):
                break
            if uid and isinstance(e.get("message_id"), str):
                text = e.get("display_text")
                items.append({"seq": e["seq"], "id": e["message_id"], "ref": uid, "user": True,
                              "text": visible(_strip_controls(text)).strip() if isinstance(text, str) else "",
                              **({"app": True} if uid in apps else {})})
        if e.get("role") != "user" and name != "message.assistant":
            keep(e, name if isinstance(name, str) and KIND.fullmatch(name) else "?")
        payload = part(e, "payload")
        meta = part(payload, "metadata")
        if e.get("role") == "assistant" and e.get("event_name") == "message.assistant":
            at = e.get("occurred_at_ms")
            if e.get("display_text_ready") is False and type(at) in (int, float) and now_ms - at < NOT_READY_MS:
                break
            run = _bare_message_id(meta.get("root_message_execution_id"))
            kind, text = meta.get("message_kind"), e.get("display_text")
            text = visible(_strip_controls(text)).strip() if isinstance(text, str) else ""
            public, extra = payload.get("visibility") == "public", attached(e) or asking(e)
            if not public and kind != "commentary":
                keep(e, "message:not-public")
            elif public and kind not in ("message", "commentary"):
                keep(e, f"message:{kind if isinstance(kind, str) and KIND.fullmatch(kind) else '?'}")
            elif public and kind == "message" and (extra or not text):
                keep(e, f"message+{extra or 'empty'}")
            if not (kind == "message" and public and isinstance(e.get("message_id"), str)):
                pass
            elif run and run == _bare_message_id(e.get("reply_to_message_id")) and run not in asked:
                items.append({"seq": e["seq"], "id": e["message_id"], "text": text})
            elif to := owner.get(run or "") or owner.get(_bare_message_id(e.get("reply_to_message_id")) or ""):
                items.append({"seq": e["seq"], "id": e["message_id"], "ref": _bare_message_id(e["message_id"]), "to": to, "text": text,
                              **({"app": True} if to in apps else {})})
        last = e["seq"]
    return items, last, odd


class Bridge(Service):
    """SDK の Service に、標準入出力の中継を足したもの"""

    def attach(self, emit) -> None:
        self.emit = emit
        self.jobs: dict[object, asyncio.Task] = {}
        self.reading: set[asyncio.Task] = set()
        self.watches: dict[str | None, tuple[asyncio.Task, asyncio.Event]] = {}
        self.locks: dict[str | None, asyncio.Lock] = {}
        self.commands: dict = {}
        self.told = asyncio.Event()       # 見せるコマンドが決まった
        self.offered: dict | None = None  # 今の接続で登録したもの
        self.ended: asyncio.Event | None = None
        self.renewing: asyncio.Task | None = None
        self.talking = 0                  # 送ってから返事が終わるまでの発言
        self.sending: dict[str | None, float] = {}  # チャットごとの、Muse が受け付ける前の発言を送り始めた時刻（ミリ秒）
        self.hold: dict[str | None, set[str]] = {}  # チャットごとの、返事を待っている発言の番号
        self.calls: dict[str, concurrent.futures.Future] = {}
        self.loop: asyncio.AbstractEventLoop | None = None

    def describe(self) -> DeviceDescription:
        self.offered = self.commands
        return self._device(self.commands)

    def _device(self, commands: dict) -> DeviceDescription:
        # SDK が標準で持つシェルの実行とファイルの読み書きは登録しない
        return DeviceDescription(
            node_id=self.identity.node_id, display_name="karakuri", version=__version__,
            model_id="karakuri-bridge", model_name="karakuri", commands=commands,
        )

    def _size(self, commands: dict) -> int:
        """上限は道具だけでなく、登録のメッセージ全体にかかる"""
        return len(encode_message(self._device(commands).register_message(uuid.uuid4().hex)))

    def run_command(self, name, params, timeout_ms=None) -> dict:
        """SDK が別のスレッドで呼ぶ。親に渡して答えを待つ"""
        if self.loop is None or name not in self.commands:
            return {"ok": False, "error": "unknown command"}
        call, answer = uuid.uuid4().hex, concurrent.futures.Future()
        self.calls[call] = answer
        try:
            self.loop.call_soon_threadsafe(self.emit, {"event": "command", "call": call, "name": name, "params": params})
            return answer.result(COMMAND_WAIT_S)
        except concurrent.futures.TimeoutError:
            return {"ok": False, "error": "karakuri did not answer in time"}
        finally:
            self.calls.pop(call, None)

    def _set_commands(self, commands) -> None:
        self.told.set()
        if not isinstance(commands, dict) or commands == self.commands:
            return
        if self._size(commands) > MAX_CONTROL_MESSAGE_BYTES:
            # 送ると SDK がエラーにし、会話までつながらなくなる
            self.emit({"event": "registered", "ok": False})
            return
        self.commands = commands
        if self.renewing is None or self.renewing.done():
            self.renewing = asyncio.ensure_future(self._renew())

    async def _renew(self) -> None:
        """登録は、つないだときに 1 回だけ送られる。返事やコマンドの途中を避けて、つなぎ直す"""
        while self.talking or self.calls:
            await asyncio.sleep(0.5)
        if self.ended is not None and self.offered != self.commands:
            self.ended.set()

    async def serve(self, session, vm, stop) -> Outcome:
        async def announce() -> None:
            await session.wait_registered()
            self.emit({"event": "state", "state": "connected", "muse": session.muse_name})
            self.emit({"event": "registered", "ok": True})

        async def relay() -> None:
            await stop.wait()
            ended.set()

        self.loop = asyncio.get_running_loop()
        ended = self.ended = asyncio.Event()
        relaying = asyncio.ensure_future(relay())
        if self.offered != self.commands:
            ended.set()  # つなぐ準備の間に変わった
        waiting = asyncio.ensure_future(announce())
        try:
            outcome = await session.run(ended)
            # ペアリングが外れたときや、接続そのものを断られたときと分ける
            if outcome is Outcome.FORBIDDEN and session._registration_error is not None and self.offered:
                self.emit({"event": "registered", "ok": False})
            # STOPPED を返すと、SDK はつなぎ直さない
            return Outcome.CLOSED if outcome is Outcome.STOPPED and not stop.is_set() else outcome
        finally:
            self.ended = None
            relaying.cancel()
            waiting.cancel()
            waiting.add_done_callback(_retrieve)
            if not self._stop.is_set():
                self.emit({"event": "state", "state": "connecting"})

    def _start_wake(self, vm, pairing, api) -> None:
        # SDK は、VM に届かなかったときだけここを呼ぶ（502・503・504）
        self.emit({"event": "state", "state": "asleep"})
        super()._start_wake(vm, pairing, api)

    def handle(self, m: dict) -> None:
        rid, op = m.get("id"), m.get("op")
        if op == "watch":
            return self._set_watch(m.get("chats"))
        if op == "commands":
            return self._set_commands(m.get("commands"))
        if op == "measure":
            commands = m.get("commands")
            size = {"bytes": self._size(commands), "limit": MAX_CONTROL_MESSAGE_BYTES} if isinstance(commands, dict) else {}
            return self.emit({"id": rid, "event": "measured", **size})
        if op == "answer":
            answer = self.calls.get(m.get("call"))
            if answer is not None and not answer.done():
                answer.set_result({"ok": True, "payload": m.get("payload")} if m.get("ok") is True else {"ok": False, "error": str(m.get("error") or "failed")})
            return
        if op in ("image", "file"):
            job = asyncio.ensure_future(self._fetch(rid, op, m.get("path")))
            self.reading.add(job)
            job.add_done_callback(self.reading.discard)
            return
        if op == "cancel":
            if rid in self.jobs:
                self.jobs[rid].cancel()
            return
        ok = (op == "chat" and rid is not None and rid not in self.jobs and "session" in m and (m["session"] is None or (isinstance(m["session"], str) and m["session"]))
              and isinstance(m.get("text"), str) and m["text"].strip() and len(m["text"]) <= MAX_TEXT
              and type(m.get("hold_s", 0)) in (int, float) and 0 <= m.get("hold_s", 0) <= MAX_HOLD_S)
        images = []
        if ok:
            try:
                for x in m.get("images", []):
                    images.append((base64.b64decode(x["data_base64"], validate=True), x["mime_type"]))
                    check_image(*images[-1])
            except (ValueError, KeyError, TypeError):
                ok = False
        if not ok:
            self.emit({"id": rid, "event": "error", "sent": "no", "error": "要求の形が正しくありません"})
            return
        job = self.jobs[rid] = asyncio.ensure_future(self._chat(rid, m["session"], m["text"], m.get("hold_s", 0), images))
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
        """発言の中身は履歴から取り、受信は合図に使う。切れていた間の分も、つながったときに分かる。

        受信に流れた知らないものは strays にためて、履歴にないものを渡す。履歴を読めなければ、次に回す。
        """
        wait = REWATCH_S[0]
        strays: list[tuple[str, dict]] = []

        def take(e: dict) -> None:
            if kind := stray(e):
                if len(strays) < MAX_STRAYS:
                    strays.append((kind, e))
                else:
                    log.warning("too many unknown events; one dropped")
                look.set()

        while True:
            session = self._routable()
            if session is None:
                await asyncio.sleep(0.5)
                continue
            opened = asyncio.Event()

            async def follow() -> None:
                _dropped.set(take)
                async for e in session.subscribe_chat(chat_id, opened=opened):
                    take(e)
                    name = e.get("event")
                    if isinstance(name, str) and name not in QUIET:  # 知らない出来事も合図にする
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
                        await self._look(session, chat_id, strays)
                        wait = REWATCH_S[0]
            except Exception as e:  # noqa: BLE001 見張りの失敗で、会話を止めない
                log.warning("watch failed: %s", type(e).__name__)
            finally:
                follower.cancel()
                follower.add_done_callback(_retrieve)
            look.clear()  # つなぎ直せば、どのみち見直す
            try:
                await asyncio.wait_for(look.wait(), wait)
            except asyncio.TimeoutError:
                pass
            wait = min(wait * 2, REWATCH_S[1])

    async def _look(self, session, chat_id: str | None, strays: list) -> None:
        path = f"/chat/history?limit={HISTORY_LIMIT}" + (f"&session_id={quote(chat_id, safe='')}" if chat_id else "")
        r = await session.request("GET", path)
        result = r["response"].get("result") if r["ok"] and isinstance(r["response"], dict) else None
        events = result.get("chat_events") if isinstance(result, dict) else None
        if not isinstance(events, list):
            raise ValueError(f"history: HTTP {r['status']}")
        # 履歴には位置情報なども入っている。渡すのは本文と番号と、対応していない型のデータだけ
        items, last, odd = spoken(events, time.time() * 1000, frozenset(self.hold.get(chat_id, ())), self.sending.get(chat_id))
        live = unseen(strays, events, odd)
        strays.clear()  # 上の取り出しからここまで await がないので、取りこぼさない
        if last or not events or live:
            self.emit({"event": "spoken", "chat": chat_id, "items": items, "last": last, "odd": odd, "live": live, "users": users(events)})

    @staticmethod
    async def _read(session, path: str, limit: int) -> tuple[int, bytes]:
        async with session.stream_http("GET", path, headers=[Header("Accept", "*/*")], max_buffer_bytes=limit) as stream:
            data = bytearray()
            if stream.status == 200:
                chunks = aiter(stream)
                while (chunk := await asyncio.wait_for(anext(chunks, None), READ_IDLE_S)) is not None:
                    data += chunk
                    if len(data) > limit:
                        raise ValueError("too large")
            return stream.status, bytes(data)

    async def _fetch(self, rid, op: str, path) -> None:
        """Muse の VM の中の画像かファイルを読む。読むだけで、何も変えない"""
        try:
            if not (isinstance(path, str) and path.startswith("workspace/") and ".." not in path.split("/")):
                raise ValueError("path")
            session = self._routable()
            if session is None:
                raise ConnectionError("not connected")
            # SDK の説明書にある、ファイルを読む口。どこからの相対かは書かれていないので、
            # なければ workspace/ を除いても試す
            for p in (path, path.removeprefix("workspace/")):
                status, data = await self._read(session, "/fs/raw/" + quote(p), MAX_IMAGE if op == "image" else MAX_FILE)
                if status != 404:
                    break
            if status != 200:
                raise ValueError(f"HTTP {status}")
            encoded = base64.b64encode(data).decode()
            if op == "file":
                return self.emit({"id": rid, "event": "file", "data": encoded})
            mime = image_type(data)
            if not mime:
                raise ValueError("not an image")
            self.emit({"id": rid, "event": "image", "url": f"data:{mime};base64,{encoded}"})
        except Exception as e:  # noqa: BLE001 読めなくても、会話を止めない
            self.emit({"id": rid, "event": op, "error": str(e)[:200] or type(e).__name__})

    async def _chat(self, rid, chat_id: str | None, text: str, hold_s: float, images: list[tuple[bytes, str]]) -> None:
        until = time.monotonic() + hold_s
        acked = started = False
        ids: set[str] = set()
        streamed: set[str] = set()

        def on_ack(got: set[str]) -> None:
            nonlocal acked
            acked = True
            ids.update(got)
            self.sending.pop(chat_id, None)
            self.hold.setdefault(chat_id, set()).update(got)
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
                self.talking += 1
                self.sending[chat_id] = time.time() * 1000
                try:
                    self.emit({"id": rid, "event": "sending"})
                    r = await chat(session, chat_id, text, on_ack,
                                   lambda t: self.emit({"id": rid, "event": "delta", "text": t}), images, streamed)
                finally:
                    self.talking -= 1
                    self.sending.pop(chat_id, None)
                    if chat_id in self.hold:
                        self.hold[chat_id] -= ids
                    # 返事を流せなかった分は、見張りが履歴から出す。親が見分けられるよう、先に知らせる
                    if ids:
                        self.emit({"event": "mine", "chat": chat_id, "ids": sorted(ids), "streamed": sorted(streamed)})
                    if chat_id in self.watches:
                        self.watches[chat_id][1].set()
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

    reader = asyncio.StreamReader(limit=MAX_LINE)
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
        await asyncio.wait_for(bridge.told.wait(), FIRST_COMMANDS_S)
    except asyncio.TimeoutError:
        pass
    try:
        await bridge.run()
    except tls.TrustStoreError as e:
        emit({"event": "state", "state": "error", "error": str(e)})
        return 1
    finally:
        listening.cancel()
        for answer in list(bridge.calls.values()):  # 待っているスレッドを終わらせる
            if not answer.done():
                answer.set_result({"ok": False, "error": "karakuri is stopping"})
        watches = [t for t, _ in bridge.watches.values()]
        for job in [*bridge.jobs.values(), *bridge.reading, *watches]:
            job.cancel()
        await asyncio.gather(listening, *bridge.jobs.values(), *watches, return_exceptions=True)
        lock.close()
    return 0


if __name__ == "__main__":
    logging.basicConfig(level=os.environ.get("BRIDGE_LOG", "WARNING"), stream=sys.stderr, format="[%(name)s] %(message)s")
    sys.exit(asyncio.run(main()))
