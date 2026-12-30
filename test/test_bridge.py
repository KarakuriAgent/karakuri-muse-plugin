"""履歴から、Muse が自分から言ったものだけを選ぶ。形は 2026-12-23 に実物で見たもの（中身は作り物）"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent / "py"))
from bridge import LinkSession, _dropped, image_type, spoken, stray, unseen, users, visible  # noqa: E402

NOW = 1_800_000_000_000


def row(seq, role, mid, run=None, reply="", name=None, kind="message", ready=True, text="x", age=0, app=False):
    meta = {"message_kind": kind, "root_message_execution_id": run, "client_latitude": 1.5, **({"client_app_id": "1"} if app else {})}
    return {"seq": seq, "role": role, "message_id": mid, "reply_to_message_id": reply, "event_name": name or f"message.{role}",
            "display_text": text, "display_text_ready": ready, "occurred_at_ms": NOW - age,
            "payload": {"visibility": "public", "metadata": meta}}


rows = [
    row(1, "user", "u1", "r1"), row(2, "assistant", "assistant-msg-r1", "r1"),              # 話しかけへの返事
    row(3, "user", "v1", app=True), row(4, "assistant", "a4", "v1"),                        # Muse アプリでの声と、その返事
    row(5, "assistant", "assistant-msg-p1", "p1", "p1", text=" おはよう\x1b "),             # 自分から
    row(6, "assistant", "c1", None, "", "delta.presentation"),                              # 飾り
    row(7, "assistant", "assistant-msg-p1b", "p1", "assistant-msg-p1"),                     # 自分からの続き
    row(8, "assistant", "k1", "p1", "p1", kind="commentary"),
    row(9, "assistant", "r1b", "r1", "r1"),                                                 # 持ち主の発言と結び付く
]
items, last, odd = spoken(rows[::-1] + ["junk", {"seq": None}], NOW)
# 持ち主の発言と、その返事も選ぶ。karakuri から送ったものかは、親が見分ける
assert [(i["seq"], i.get("user"), i.get("to")) for i in items] == [
    (1, True, None), (2, None, "u1"), (3, True, None), (4, None, "v1"), (5, None, None), (7, None, None), (9, None, "u1")] and last == 9, items
assert items[0] == {"seq": 1, "id": "u1", "ref": "u1", "user": True, "text": "x"}, items[0]
# Muse アプリで書いたもの（client_app_id がある）と、その返事に印を付ける
assert [i["seq"] for i in items if i.get("app")] == [3, 4], items
assert items[1]["ref"] == "r1" and items[4] == {"seq": 5, "id": "assistant-msg-p1", "text": "おはよう"}, items
# 返事を待っている発言の手前で止める
items, last, _ = spoken(rows, NOW, frozenset({"u1"}))
assert items == [] and last == 0, (items, last)
items, last, _ = spoken(rows, NOW, frozenset({"v1"}))
assert [i["seq"] for i in items] == [1, 2] and last == 2, (items, last)
# 受け付けを待っている間は、送り始めた頃より後の持ち主の発言の手前で止める
items, last, _ = spoken(rows, NOW, frozenset(), NOW + 120_000)
assert last == 9, last
items, last, _ = spoken(rows, NOW, frozenset(), NOW)
assert items == [] and last == 0, (items, last)

assert [(o["seq"], o["type"]) for o in odd] == [(6, "delta.presentation")], odd
assert odd[0]["shape"]["payload"]["metadata"]["client_latitude"] == "num" and "1.5" not in str(odd[0]["shape"])
assert odd[0]["data"]["payload"]["metadata"]["client_latitude"] == 1.5  # 会話に出すほうは、届いたまま

picture = {**row(12, "assistant", "p4", "p4", "p4", text=""), "payload": {**rows[4]["payload"], "metadata": {"message_kind": "message", "root_message_execution_id": "p4"},
           "attachments": [{"type": "image", "mime_type": "image/png", "url": "https://secret.example/x", "a@b.c": "秘密"}]}}
both = {**picture, "seq": 13, "message_id": "p5", "display_text": "写真です"}
plain = {**row(14, "assistant", "p6", "p6", "p6"), "payload": {**row(14, "assistant", "p6", "p6", "p6")["payload"], "content": [{"type": "text", "text": "x"}]}}
items, _, odd = spoken([picture, both, plain, row(15, "assistant", "p7", "p7", "p7", kind="card")], NOW)
assert [i["text"] for i in items] == ["", "写真です", "x"], items
assert [(o["seq"], o["type"]) for o in odd] == [(12, "message+image/png"), (13, "message+image/png"), (15, "message:card")], odd
assert odd[0]["shape"]["payload"]["attachments"] == [{"type": "image", "mime_type": "image/png", "url": "str", "?": "str"}]
shapes = str([o["shape"] for o in odd])
assert "secret" not in shapes and "写真" not in shapes and "秘密" not in shapes
assert odd[0]["data"] is picture
choice = row(16, "assistant", "p8", "p8", "p8")
choice["payload"]["metadata"]["choices"] = [{"label": "はい"}, {"label": "いいえ"}]
none = row(17, "assistant", "p9", "p9", "p9")
none["payload"]["metadata"]["choices"] = []
hidden = row(18, "assistant", "p10", "p10", "p10")
hidden["payload"]["visibility"] = "private"
items, _, odd = spoken([choice, none, hidden], NOW)
assert [i["seq"] for i in items] == [16, 17], items
assert [(o["seq"], o["type"]) for o in odd] == [(16, "message+choices"), (18, "message:not-public")] and odd[0]["data"] is choice, odd
tag = row(19, "assistant", "p11", "p11", "p11")
tag["payload"]["metadata"]["display_tag"] = {"action": {"connection": {"x": 1}}}
assert spoken([tag], NOW)[2] == []
assert [(u["seq"], u["text"]) for u in users([*rows, {"role": "user"}])] == [(1, "x"), (3, "x")] and all(u["id"] for u in users(rows))
assert [image_type(b) for b in (b"\x89PNG\r\n\x1a\n", b"\xff\xd8\xff", b"RIFF0000WEBP", b"<svg")] == ["image/png", "image/jpeg", "image/webp", None]
big = {**picture, "blob": {f"k{i}": {f"j{n}": {"x": 1} for n in range(40)} for i in range(40)}}
o = spoken([big], NOW)[2][0]
assert len(str(o["shape"])) < 4_000

draft = row(10, "assistant", "p2", "p2", "p2", ready=False)
after = row(11, "assistant", "p3", "p3", "p3")
assert spoken([*rows, draft, after], NOW)[1] == 9                       # 書き終わるまで、先へ進まない
assert spoken([*rows, {**draft, "occurred_at_ms": NOW - 3_600_000}, after], NOW)[1] == 11   # いつまでも終わらないものは飛ばす
assert spoken([], NOW) == ([], 0, [])


def ev(name, mid=None, **payload):
    return {"type": "event", "event": name, "payload": {"message_id": mid, **payload}}


assert [stray(e) for e in [
    ev("delta.text_append", text="x"), ev("message.user", content=[{"type": "image"}]), ev("agent.status", activity_code="thinking"),
    ev("task.status", status="completed"), {"type": "ping"}, ev("message.assistant", content="x")]] == [None] * 6
assert [stray(e) for e in [
    ev("task.status", status="awaiting_approval"), ev("agent.status", activity_code="working", actions=[{"x": 1}]), ev("confirm.shown"),
    {"type": "dialog"}, ev("message.assistant", choices=[{"label": "はい"}]), {"type": "event"}]] == [
    "task.status:awaiting_approval", "agent.status+actions", "confirm.shown", "stream:dialog", "message.assistant+choices", "?"]
# 履歴からも出るものは、二重に渡さない
live = unseen([("a", ev("delta.presentation", "c1")), ("b", ev("delta.presentation", "zz")), ("c", ev("message.assistant", "p4")), ("d", {"type": "dialog", "t": "消しますか"})],
              rows, [{"id": "assistant-msg-p4"}])
assert [o["type"] for o in live] == ["b", "d"] and live[1]["data"]["t"] == "消しますか", live
# SDK が落とすものも受け取り、SDK への返し方は変えない
caught = []
token = _dropped.set(caught.append)
assert LinkSession._chat_event(b'{"type":"dialog"}\n') is None and LinkSession._chat_event(b"broken\n") is None and LinkSession._chat_event(b"\n") is None
assert LinkSession._chat_event(b'{"type":"event","event":"x"}\n') == {"type": "event", "event": "x"}
_dropped.reset(token)
assert [c["type"] for c in caught] == ["dialog", "malformed"], caught
print("ok")


async def watching() -> None:
    """つながったら履歴を見て、合図が来たらもう一度見る。受信が切れたらつなぎ直す"""
    import asyncio

    import bridge as B

    B.REWATCH_S = (0.1, 0.1)
    out, signal, opens = [], asyncio.Queue(), []

    class Session:
        async def subscribe_chat(self, chat, *, opened):
            opens.append(chat)
            opened.set()
            while (e := await signal.get()) != "cut":
                yield {"type": "event", "event": e}

        async def request(self, method, path):
            assert (method, path) == ("GET", "/chat/history?limit=30"), path
            return {"ok": True, "status": 200, "response": {"result": {"chat_events": rows}}}

    b = B.Bridge.__new__(B.Bridge)
    b.attach(out.append)
    b._routable = lambda: session
    session = Session()
    b.handle({"op": "watch", "chats": [None]})
    await asyncio.sleep(1.3)
    assert [m["last"] for m in out] == [9], out
    assert "1.5" not in str(out[0]["items"]) and [o["seq"] for o in out[0]["odd"]] == [6]
    signal.put_nowait("agent.status")
    signal.put_nowait("message.assistant")
    signal.put_nowait("delta.message_done")
    await asyncio.sleep(1.3)
    assert len(out) == 2, out
    signal.put_nowait("delta.presentation")  # 知らない出来事でも見直す
    await asyncio.sleep(1.3)
    assert len(out) == 3 and [o["type"] for o in out[2]["live"]] == ["delta.presentation"] and not out[1]["live"], out
    signal.put_nowait("cut")
    await asyncio.sleep(1.5)
    assert len(opens) == 2 and len(out) == 4, (opens, out)
    b.handle({"op": "watch", "chats": []})
    assert not b.watches


import asyncio  # noqa: E402

asyncio.run(watching())
print("watch ok")


async def main_chat() -> None:
    """メインチャットに送り、自分の発言への返事だけを受け取る"""
    import bridge as B

    sent, events = [], asyncio.Queue()

    def event(name, mid, **payload):
        return {"type": "event", "event": name, "payload": {"session_id": "MAIN", "message_id": mid, **payload}}

    class Session:
        async def subscribe_chat(self, chat, *, opened):
            assert chat is None
            opened.set()
            while True:
                yield await events.get()

        class _device:
            node_id = "node"

        async def _post_chat(self, body):
            sent.append(body)
            return self.reply(body["message"])

        async def send_image(self, data, mime, chat, *, message):
            sent.append((data, mime, message, chat))
            return self.reply(message)

        async def send_chat(self, text, chat):
            sent.append((text, chat))
            return self.reply(text)

        def reply(self, text):
            for e in [
                event("message.user", "app", content="アプリから"), event("message.assistant", "r0", content="アプリへの返事"),
                event("message.user", "u1", content=text), event("message.assistant", "r1", content="返事です"),
                event("message.user", "app2", content="またアプリから"), event("message.assistant", "r2", content="別の返事"),
            ]:
                events.put_nowait(e)
            return {"ok": True, "status": 200, "response": {"result": {"message_id": "u1", "session_id": "MAIN"}}}

    out = []
    b = B.Bridge.__new__(B.Bridge)
    b.attach(out.append)
    session = Session()
    b._routable = lambda: session
    b.handle({"id": 1, "op": "chat", "session": None, "text": "やあ"})
    await asyncio.wait_for(asyncio.gather(*b.jobs.values()), 20)
    assert sent == [("やあ", None)] and out[-1] == {"id": 1, "event": "done", "text": "返事です", "rewritten": False}, out
    # 返事の前に、karakuri から送った発言と、流した返事の番号を知らせる
    assert out[-2] == {"event": "mine", "chat": None, "ids": ["u1"], "streamed": ["r1"]}, out
    assert b.hold == {None: set()} and b.sending == {}, (b.hold, b.sending)
    jpeg = {"mime_type": "image/jpeg", "data_base64": "/9j/"}
    b.handle({"id": 3, "op": "chat", "session": None, "text": "これは？", "images": [jpeg]})
    await asyncio.wait_for(asyncio.gather(*b.jobs.values()), 20)
    assert sent[1:] == [(b"\xff\xd8\xff", "image/jpeg", "これは？", None)] and out[-1]["text"] == "返事です", (sent, out)
    b.handle({"id": 5, "op": "chat", "session": None, "text": "2 枚", "images": [jpeg, jpeg]})
    await asyncio.wait_for(asyncio.gather(*b.jobs.values()), 20)
    item = {"type": "image", **jpeg}
    assert sent[2] == {"message": "2 枚", "output_modality": "text", "device_id": "node", "items": [{"type": "text", "text": "2 枚"}, item, item]}, sent[2]
    assert out[-1]["text"] == "返事です", out[-1]
    B.send(session, "side", "x", [(b"a", "image/png")] * 2).close()
    for bad in ({**jpeg, "mime_type": "image/heic"}, {**jpeg, "data_base64": "?"}, {**jpeg, "data_base64": "AAAA" * 800_000}, {}, "x"):
        b.handle({"id": 4, "op": "chat", "session": None, "text": "x", "images": [jpeg, bad]})
        assert out[-1]["sent"] == "no" and not b.jobs, out[-1]
    b.handle({"id": 2, "op": "chat", "text": "行き先なし"})
    assert out[-1]["sent"] == "no", out[-1]


asyncio.run(main_chat())
print("main ok")


async def images() -> None:
    """Muse の中の画像だけを読む"""
    import contextlib

    import bridge as B

    out, asked = [], []

    class Stream:
        def __init__(self, status, data):
            self.status, self.data = status, data

        async def __aiter__(self):
            yield self.data

    class Session:
        @contextlib.asynccontextmanager
        async def stream_http(self, method, path, **_):
            asked.append((method, path))
            yield Stream(404, b"") if "none" in path else Stream(200, b"<html>" if "html" in path else b"\xff\xd8\xff")

    b = B.Bridge.__new__(B.Bridge)
    b.attach(out.append)
    b._routable = lambda: session
    session = Session()
    for i, path in enumerate(["workspace/a b.jpg", "workspace/none", "workspace/html", "workspace/../etc", "/etc/passwd", None]):
        b.handle({"id": i, "op": "image", "path": path})
    await asyncio.gather(*b.reading)
    urls = {m["id"]: m.get("url") for m in out}
    assert urls == {0: "data:image/jpeg;base64,/9j/", 1: None, 2: None, 3: None, 4: None, 5: None}, out
    out.clear()
    for i, path in enumerate(["workspace/html", "workspace/none", "/etc/passwd"]):
        b.handle({"id": i, "op": "file", "path": path})
    await asyncio.gather(*b.reading)
    assert {m["id"]: (m["event"], m.get("data")) for m in out} == {0: ("file", "PGh0bWw+"), 1: ("file", None), 2: ("file", None)}, out
    assert sorted({p for _, p in asked}) == ["/fs/raw/none", "/fs/raw/workspace/a%20b.jpg", "/fs/raw/workspace/html", "/fs/raw/workspace/none"], asked


asyncio.run(images())
print("images ok")

mark = "\n\n[[hatch_widget:widget-1]]"
assert visible(f"A{mark}") == "A" and visible(f"A{mark}\n\nB") == "A\n\nB" and visible(mark) == ""
grown, sent = f"見て [1] {mark}", ""
for n in range(len(grown) + 1):  # 少しずつ届いても、目印を途中まで出さない
    now = visible(grown[:n], False)
    assert now.startswith(sent) and "[[" not in now, (n, now)
    sent = now
assert sent == visible(grown) == "見て [1]"
print("marks ok")


async def commands() -> None:
    """登録し直しは返事の途中を避け、呼び出しは親の答えを待つ"""
    import json
    import bridge as B

    out = []
    b = B.Bridge.__new__(B.Bridge)
    b.identity = type("I", (), {"node_id": "n"})()
    b._stop = asyncio.Event()
    b.attach(out.append)
    spec = {"karakuri.a": {"description": "あ" * 100, "required": {}, "optional": {}, "timeout_ms": 60000}}

    b.handle({"id": 1, "op": "measure", "commands": {}})
    b.handle({"id": 2, "op": "measure", "commands": spec})
    empty, one = out[0], out[1]
    assert empty["limit"] == B.MAX_CONTROL_MESSAGE_BYTES == 256 * 1024
    assert one["bytes"] - empty["bytes"] == len(json.dumps(spec, separators=(",", ":"))) - 2, out  # 日本語は 1 文字 6 バイト
    out.clear()

    class Session:
        muse_name = "テスト"

        def __init__(self, outcome=None):
            self.outcome = outcome
            self._registration_error = ConnectionError("rejected") if outcome else None

        async def wait_registered(self):
            if self.outcome:
                raise self._registration_error

        async def run(self, stop):
            if self.outcome:
                return self.outcome
            await stop.wait()
            return B.Outcome.STOPPED

    big = {f"karakuri.a{i}": spec["karakuri.a"] for i in range(500)}
    b.handle({"op": "commands", "commands": big})
    assert out == [{"event": "registered", "ok": False}] and b.commands == {}, "大きすぎるものは送らない"
    out.clear()

    stop = asyncio.Event()
    assert b.describe().commands == {}
    serving = asyncio.ensure_future(b.serve(Session(), None, stop))
    await asyncio.sleep(0.05)
    b.talking = 1
    b.handle({"op": "commands", "commands": spec})
    await asyncio.sleep(0.7)
    assert not serving.done(), "返事の途中では、つなぎ直さない"
    b.talking = 0
    assert await asyncio.wait_for(serving, 2) is B.Outcome.CLOSED, "SDK がつなぎ直す終わり方にする"
    assert b.describe().commands == spec

    out.clear()
    serving = asyncio.ensure_future(b.serve(Session(), None, stop))
    await asyncio.sleep(0.05)
    assert {"event": "registered", "ok": True} in out
    running = asyncio.get_running_loop().run_in_executor(None, b.run_command, "karakuri.a", {"q": 1})
    while not (asked := [m for m in out if m["event"] == "command"]):
        await asyncio.sleep(0.01)
    assert asked[0]["name"] == "karakuri.a" and asked[0]["params"] == {"q": 1}
    b.handle({"op": "answer", "call": asked[0]["call"], "ok": True, "payload": {"x": 1}})
    assert await running == {"ok": True, "payload": {"x": 1}} and not b.calls
    assert b.run_command("system.run", {})["ok"] is False
    stop.set()
    assert await asyncio.wait_for(serving, 2) is B.Outcome.STOPPED

    out.clear()
    assert await b.serve(Session(B.Outcome.FORBIDDEN), None, asyncio.Event()) is B.Outcome.FORBIDDEN
    assert {"event": "registered", "ok": False} in out and {"event": "registered", "ok": True} not in out


asyncio.run(commands())
print("commands ok")
