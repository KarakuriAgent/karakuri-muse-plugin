"""py/bridge.py を動かし、本物の Muse と話して Bot 機能の見込みを確かめる（利用枠を少し使う）。

  python3 proto/try_chat.py [つながるまで待つ秒数（既定 45）]

サイドチャットを 2 つ作り、同時に別の合言葉を教えて、返事の出方・前の話の記憶・混ざらないかを見る。
"""
import json
import os
import queue
import secrets
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
env = {"MUSEGADGET_STATE_DIR": str(Path.home() / ".local/state/karakuri-muse-network"), **os.environ}


class Bridge:
    def __init__(self) -> None:
        self.p = subprocess.Popen(["uv", "run", "--script", str(ROOT / "py/bridge.py")], stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE, text=True, env=env)
        self.q: queue.Queue = queue.Queue()
        threading.Thread(target=self._read, daemon=True).start()
        self.n = 0

    def _read(self) -> None:
        for line in self.p.stdout:
            self.q.put((time.monotonic(), json.loads(line)))
        self.q.put((time.monotonic(), None))

    def wait_connected(self, timeout: float = 45) -> str:
        end = time.monotonic() + timeout
        while True:
            try:
                _, m = self.q.get(timeout=max(0.1, end - time.monotonic()))
            except queue.Empty:
                raise SystemExit(f"✗ {timeout:.0f} 秒待ってもつながりません。Muse が休んでいるなら、Muse アプリを開くと起きます") from None
            if m is None:
                raise SystemExit("bridge が終わってしまいました")
            if m.get("state") == "unpaired":
                raise SystemExit("まだペアリングしていません")
            if m.get("state") == "connected":
                return m.get("muse") or "?"

    def talk(self, *asks: tuple[str, str]) -> list[dict]:
        """(サイドチャット, 文) を同時に送り、全部の返事を待つ"""
        start, got = time.monotonic(), {}
        for chat, text in asks:
            self.n += 1
            got[self.n] = {"deltas": 0, "first": None, "streamed": ""}
            self.p.stdin.write(json.dumps({"id": self.n, "op": "chat", "session": chat, "text": text}) + "\n")
        self.p.stdin.flush()
        left = set(got)
        while left:
            at, m = self.q.get(timeout=300)
            if m is None:
                raise SystemExit("bridge が終わってしまいました")
            r = got.get(m.get("id"))
            if r is None:
                continue
            if m["event"] == "ack":
                r["ack"] = at - start
            elif m["event"] == "delta":
                r["deltas"] += 1
                r["first"] = r["first"] or at - start
                r["streamed"] += m["text"]
            elif m["event"] in ("done", "error"):
                r.update(m, end=at - start)
                left.discard(m["id"])
        return list(got.values())


def show(label: str, r: dict) -> None:
    if r["event"] == "error":
        print(f"  {label}: ✗ {r['error']}（送信: {r['sent']}）")
        return
    first = f"{r['first']:.1f}" if r["first"] else "-"
    print(f"  {label}: 受付 {r.get('ack', 0):.1f}s / 最初の文字 {first}s / 終わり {r['end']:.1f}s / {r['deltas']} 回に分けて届いた"
          f"{' / 途中が書き換わった' if r['rewritten'] else ''}\n     「{r['text'][:160]}」")


def main() -> int:
    b = Bridge()
    ok = {}
    try:
        t = time.monotonic()
        print(f"✓ つながりました（{b.wait_connected(float(sys.argv[1]) if len(sys.argv) > 1 else 45)}、{time.monotonic() - t:.1f}s）")
        a, c = str(uuid.uuid4()), str(uuid.uuid4())
        wa, wc = f"りんご{secrets.randbelow(9000) + 1000}", f"みかん{secrets.randbelow(9000) + 1000}"
        teach = "karakuri の接続テストです。このチャットの合言葉は「{}」です。長期の記憶には保存せず、「わかりました」とだけ答えてください。"
        print("\n1. 2 つのチャットに、同時に別の合言葉を教える")
        ra, rc = b.talk((a, teach.format(wa)), (c, teach.format(wc)))
        show("A", ra), show("B", rc)

        print("\n2. それぞれに、合言葉を聞く")
        ask = "このチャットの合言葉は何でしたか。合言葉だけを答えてください。"
        qa, qc = b.talk((a, ask), (c, ask))
        show("A", qa), show("B", qc)
        ta, tc = qa.get("text", ""), qc.get("text", "")
        ok["前の話を覚えている"] = wa in ta and wc in tc
        ok["2 つの会話が混ざらない"] = wc not in ta and wa not in tc

        print("\n3. 長めの返事が、順に出るか")
        [long] = b.talk((a, "道具は使わず、雨の日の過ごし方を 400 字くらいの文章で書いてください。"))
        show("A", long)
        ok["返事が順に出る"] = long["deltas"] >= 3 and not long.get("rewritten")

        print("\n4. A で、もう 1 つのチャットの合言葉を聞く（Muse の記憶が分かれているか）")
        [x] = b.talk((a, "同じころに、別のサイドチャットでも合言葉を教えました。それが分かりますか。分かればその合言葉を、分からなければ「分かりません」と答えてください。"))
        show("A", x)
        if x["event"] == "done":
            print(f"  → 別のチャットの内容は{'見えている' if wc in x['text'] else '答えに出なかった'}")

        print()
        for k, v in ok.items():
            print(f"{'✓' if v else '✗'} {k}")
    finally:
        t = time.monotonic()
        b.p.stdin.close()
        try:
            print(f"bridge は {time.monotonic() - t:.1f}s で終わりました（終了コード {b.p.wait(20)}）")
        except subprocess.TimeoutExpired:
            b.p.kill()
            print("✗ bridge が終わらないので止めました")
    return 0 if ok and all(ok.values()) else 1


if __name__ == "__main__":
    sys.exit(main())
