"""履歴から、Muse が自分から言ったものだけを選ぶ。形は 2026-12-23 に実物で見たもの（中身は作り物）"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent / "py"))
from bridge import spoken  # noqa: E402

NOW = 1_800_000_000_000


def row(seq, role, mid, run=None, reply="", name=None, kind="message", ready=True, text="x", age=0):
    return {"seq": seq, "role": role, "message_id": mid, "reply_to_message_id": reply, "event_name": name or f"message.{role}",
            "display_text": text, "display_text_ready": ready, "occurred_at_ms": NOW - age,
            "payload": {"visibility": "public", "metadata": {"message_kind": kind, "root_message_execution_id": run, "client_latitude": 1.5}}}


rows = [
    row(1, "user", "u1", "r1"), row(2, "assistant", "assistant-msg-r1", "r1"),              # 話しかけへの返事
    row(3, "user", "v1"), row(4, "assistant", "a4", "v1"),                                  # 声での返事
    row(5, "assistant", "assistant-msg-p1", "p1", "p1", text=" おはよう\x1b "),             # 自分から
    row(6, "assistant", "c1", None, "", "delta.presentation"),                              # 飾り
    row(7, "assistant", "assistant-msg-p1b", "p1", "assistant-msg-p1"),                     # 自分からの続き
    row(8, "assistant", "k1", "p1", "p1", kind="commentary"),
    row(9, "assistant", "r1b", "r1", "r1"),                                                 # 持ち主の発言と結び付く
]
items, last = spoken(rows[::-1] + ["junk", {"seq": None}], NOW)
assert [i["seq"] for i in items] == [5, 7] and last == 9, items
assert items[0] == {"seq": 5, "id": "assistant-msg-p1", "text": "おはよう"}, items[0]

draft = row(10, "assistant", "p2", "p2", "p2", ready=False)
after = row(11, "assistant", "p3", "p3", "p3")
assert spoken([*rows, draft, after], NOW)[1] == 9                       # 書き終わるまで、先へ進まない
assert spoken([*rows, {**draft, "occurred_at_ms": NOW - 3_600_000}, after], NOW)[1] == 11   # いつまでも終わらないものは飛ばす
assert spoken([], NOW) == ([], 0)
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
                yield {"event": e}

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
    assert "latitude" not in str(out)
    signal.put_nowait("agent.status")
    signal.put_nowait("message.assistant")
    signal.put_nowait("delta.message_done")
    await asyncio.sleep(1.3)
    assert len(out) == 2, out
    signal.put_nowait("cut")
    await asyncio.sleep(1.5)
    assert len(opens) == 2 and len(out) == 3, (opens, out)
    b.handle({"op": "watch", "chats": []})
    assert not b.watches


import asyncio  # noqa: E402

asyncio.run(watching())
print("watch ok")


async def commands() -> None:
    """許したコマンドだけを見せ、親の答えを Muse に返す"""
    import os

    import bridge as B

    os.environ["MUSE_COMMANDS"] = "karakuri.deliver"
    out = []
    b = B.Bridge.__new__(B.Bridge)
    b.attach(out.append)
    assert list(b.commands) == ["karakuri.deliver"]
    assert not b.run_command("karakuri.report", {})["ok"] and not out
    waiting = asyncio.create_task(asyncio.to_thread(b.run_command, "karakuri.deliver", {"contact": "x"}))
    await asyncio.sleep(0.1)
    b.handle({"call": out[0]["call"], "ok": True, "payload": {"shown": True}})
    assert await waiting == {"ok": True, "payload": {"shown": True}} and not b.calls


asyncio.run(commands())
print("commands ok")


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

        async def send_chat(self, text, chat):
            sent.append((text, chat))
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
    b.handle({"id": 2, "op": "chat", "text": "行き先なし"})
    assert out[-1]["sent"] == "no", out[-1]


asyncio.run(main_chat())
print("main ok")
