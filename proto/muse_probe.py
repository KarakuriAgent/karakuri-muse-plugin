# /// script
# requires-python = ">=3.12,<3.15"
# dependencies = [
#   "musegadget @ https://github.com/facebookincubator/muse-gadget-sdk/archive/dfff3ea5e2b97b493b0b6495cb290dd2221662ed.tar.gz#subdirectory=linux&sha256=e83e05cb5cf1a9880e4437a9ab10ddc5f78fd3bce8f9ab5ab78c4220d8595a11",
# ]
# ///
"""Muse ネットワークを、機器としてつないだ karakuri から使えるかを確かめる試作。

  uv run proto/muse_probe.py direct    一覧を直接読めるか（読むだけ。Muse は動かない）
  uv run proto/muse_probe.py ask       自分の Muse に connection.list を呼んでもらえるか（利用枠を少し使う）

誰にもメッセージを送らず、つながりや設定も変えない。
"""
from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import sys
import uuid
from pathlib import Path

STATE_DIR = Path.home() / ".local/state/karakuri-muse-network"
os.environ.setdefault("MUSEGADGET_STATE_DIR", str(STATE_DIR))

from musegadget import __version__, config, identity, tls  # noqa: E402
from musegadget.link_client import DeviceDescription, Outcome  # noqa: E402
from musegadget.service import Service, send_and_wait  # noqa: E402

CONNECT_WAIT_S = 120
ANSWER_WAIT_S = 240

# 読むだけの GET。1 行目は SDK の資料にある口で、つながっていることの確かめに使う。
# /peers は公開の資料にない（Muse アプリの解析記事に出てくる）。断られたら、それが答え
DIRECT = [
    ("gadget", "/api/gadget/me", "自分の Muse の名前（公式の口。通るはず）"),
    ("daemon", "/peers/status", "Muse ネットワークの状態"),
    ("daemon", "/peers", "つながっている相手の一覧"),
]

ASK = """[karakuri の接続テスト]
これはテストです。次の 2 つだけを行い、誰にもメッセージを送らず、設定やつながりも変えないでください。

1. connection.list を limit=5 で呼ぶ。相手の名前は書かず、呼べたか、件数だけを答える
2. この機器のコマンド karakuri.ping を呼び、返ってきた code を答える

呼べなかったものは、推測で補わず、出たエラーをそのまま書いてください。"""


def shape(value, depth: int = 0):
    """中身を出さずに、形だけにする（結果を人に見せても、相手の名前などが漏れないように）"""
    if isinstance(value, dict):
        return {k: shape(v, depth + 1) for k, v in value.items()} if depth < 4 else "{…}"
    if isinstance(value, list):
        return [f"{len(value)} 件", *([shape(value[0], depth + 1)] if value else [])]
    return type(value).__name__


class Probe(Service):
    """1 回つないで work を行い、終わったら切る"""

    work = None
    code = ""
    pinged = False
    finished = False

    def describe(self) -> DeviceDescription:
        # SDK が標準で持つシェルの実行とファイルの読み書きは登録しない
        return DeviceDescription(
            node_id=self.identity.node_id, display_name="karakuri", version=__version__,
            model_id="karakuri-bridge", model_name="karakuri (test)",
            commands={"karakuri.ping": {"description": "Connection test. Takes no parameters and returns a code.",
                                        "required": {}, "optional": {}, "timeout_ms": 10000}},
        )

    def run_command(self, name, params, timeout_ms=None) -> dict:
        if name != "karakuri.ping":
            return {"ok": False, "error": "unknown command"}
        self.pinged = True
        return {"ok": True, "payload": {"code": self.code}}

    async def serve(self, session, vm, stop) -> Outcome:
        link = asyncio.ensure_future(session.run(stop))
        try:
            await session.wait_registered()
            print("✓ Muse につながり、機器として登録されました\n")
            await self.work(session)
            self.finished = True
            self.stop()
            stop.set()
        finally:
            if not self.finished:
                stop.set()
            outcome = await link
        return outcome


async def direct(session, show: bool) -> None:
    for service, path, label in DIRECT:
        print(f"GET {path}  … {label}")
        try:
            r = await session.request("GET", path, headers=session._http_headers(), service=service, timeout=20)
        except Exception as e:  # noqa: BLE001 1 つの失敗で、残りをやめない
            print(f"  → 失敗: {type(e).__name__}: {e}\n")
            continue
        if r["ok"]:
            body = r["response"] if show else shape(r["response"])
            print(f"  → HTTP {r['status']} 読めた\n{json.dumps(body, ensure_ascii=False, indent=2)}\n")
        else:
            why = {401: "認証されない", 403: "機器には許されていない", 404: "その口がない", 405: "読み方が違う"}
            print(f"  → HTTP {r['status']} {why.get(r['status'], '')}: {str(r['response'])[:300]}\n")


async def ask(session, probe: Probe) -> None:
    probe.code = uuid.uuid4().hex[:8]
    chat = str(uuid.uuid4())
    print(f"新しいサイドチャットで Muse に頼みました。最大 {ANSWER_WAIT_S} 秒待ちます…\n")
    r = await send_and_wait(session, lambda: session.send_chat(ASK, chat), chat, ANSWER_WAIT_S)
    print("── Muse の返事 ──")
    print(r.get("reply") or f"（返事なし: {r.get('detail') or r.get('error') or r})")
    if r.get("partial"):
        print("（途中まで）")
    print("─────────────")
    # Muse の言葉ではなく、こちらに届いた事実で確かめる
    print(f"karakuri.ping は{'実際に呼ばれました' if probe.pinged else '呼ばれていません'}（code={probe.code}）")


async def connect(work) -> int:
    probe = Probe(identity.load_or_create(), None, config.sdk_token(), guide=None)
    probe.work = (lambda s: work(s, probe))
    waiting = asyncio.ensure_future(probe.run())
    try:
        await asyncio.wait_for(waiting, CONNECT_WAIT_S + ANSWER_WAIT_S)
    except asyncio.TimeoutError:
        pass
    if not probe.finished:
        print("✗ 最後まで行えませんでした。-v を付けると、接続の記録が出ます")
        return 1
    return 0


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("action", choices=["direct", "ask"])
    p.add_argument("-v", "--verbose", action="store_true", help="接続の記録を出す")
    p.add_argument("--show", action="store_true", help="direct: 形だけでなく中身も出す（相手の名前などを含む）")
    a = p.parse_args()
    logging.basicConfig(level=logging.INFO if a.verbose else logging.ERROR, format="  [%(name)s] %(message)s")

    try:
        if config.load_json(config.PAIRING_FILE) is None:
            print("まだペアリングしていません。先に py/pair.py を動かしてください")
            return 1
        work = (lambda s, _: direct(s, a.show)) if a.action == "direct" else ask
        return asyncio.run(connect(work))
    except tls.TrustStoreError as e:
        print(f"✗ {e}")
        return 1
    except KeyboardInterrupt:
        print("\nやめました")
        return 130


if __name__ == "__main__":
    sys.exit(main())
