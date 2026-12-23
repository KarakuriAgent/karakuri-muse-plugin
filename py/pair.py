# /// script
# requires-python = ">=3.12,<3.15"
# dependencies = [
#   "musegadget @ https://github.com/facebookincubator/muse-gadget-sdk/archive/dfff3ea5e2b97b493b0b6495cb290dd2221662ed.tar.gz#subdirectory=linux&sha256=e83e05cb5cf1a9880e4437a9ab10ddc5f78fd3bce8f9ab5ab78c4220d8595a11",
#   "pyobjc-framework-CoreBluetooth>=11",
# ]
# ///
"""スマホの Muse アプリと、この Mac をペアリングする（最初の 1 回だけ）。

  uv run --script py/pair.py pair   --dir <状態のフォルダ>
  uv run --script py/pair.py forget --dir <状態のフォルダ>   保存したペアリングとトークンを消す
"""
from __future__ import annotations

import argparse
import getpass
import logging
import os
import subprocess
import sys

import mac_ble
from musegadget import config, identity, tls


def read_token() -> str:
    """トークンを、画面にも履歴にも残さずに受け取る。端末がなければ、Mac のダイアログで聞く"""
    if sys.stdin.isatty():
        print("SDK トークンを貼ってください（画面には出ません）。https://gadgets.muse.ai/settings/sdk-tokens")
        return getpass.getpass("SDK トークン: ").strip()
    print("Mac に出たダイアログに、SDK トークンを貼ってください", flush=True)
    script = """set answer to display dialog "Muse の SDK トークン（mgst_…）をコピーしてから「続ける」を押してください。欄が空なら、クリップボードのトークンを使います。" & return & return & "作る場所: gadgets.muse.ai/settings/sdk-tokens" ¬
        with title "karakuri と Muse のペアリング" default answer "" with hidden answer ¬
        buttons {"やめる", "続ける"} default button "続ける" cancel button "やめる" giving up after 480
    if gave up of answer then error "時間切れ" number 1000
    return text returned of answer"""
    r = subprocess.run(["/usr/bin/osascript", "-e", script], capture_output=True, text=True, stdin=subprocess.DEVNULL)
    if r.returncode:
        why = "やめるが押されました" if "-128" in r.stderr else "時間切れです" if "(1000)" in r.stderr else r.stderr.strip()
        print(f"ダイアログ: {why}")
        return ""
    typed = r.stdout.strip()
    if typed:
        return typed
    # 欄に貼れなかったときのため。SDK トークンの形をしたものだけを使う
    clip = subprocess.run(["/usr/bin/pbpaste"], capture_output=True, text=True).stdout.strip()
    if clip.startswith("mgst_"):
        return clip
    print("欄が空で、クリップボードにも SDK トークン（mgst_…）がありませんでした")
    return ""


def do_pair(force: bool) -> int:
    sys.modules["musegadget.ble_server"] = mac_ble  # Linux 専用の受け口を、Mac 用に差し替える
    from musegadget.ble_setup import BluetoothUnavailable
    from musegadget.pair import PairOutcome, pair

    identity.load_or_create()  # 状態のフォルダを、本人だけが読める形で作る
    token_file = config.state_dir() / config.SDK_TOKEN_FILE
    if not token_file.exists():
        os.environ[config.SDK_TOKEN_ENV] = read_token()
        try:
            token = config.sdk_token()
        except ValueError as e:
            print(f"✗ {e}")
            return 1
        if not token:
            print("✗ トークンが空です")
            return 1
        with os.fdopen(os.open(token_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as f:
            f.write(token)

    def on_open(window) -> None:
        print(f"""
スマホの Muse アプリで:
  1. 設定 → Devices → Developer mode の「Allow community devices」をオン
  2. 設定 → Devices → ＋ で「{mac_ble.BLE_NAME}」を選ぶ
  3. Wi-Fi は、表示されたものを選ぶ（パスワードは不要）
{window.timeout_s // 60} 分待ちます。やめるときは Ctrl-C。""", flush=True)

    try:
        result = pair(on_open=on_open, force=force, timeout_s=300)
    except BluetoothUnavailable as e:
        print(f"✗ {e}")
        return 1
    if result.outcome is PairOutcome.PAIRED:
        who = (config.load_json(config.PAIRING_FILE) or {}).get("username") or "不明"
        print(f"\n✓ ペアリングできました。相手のアカウント: {who}\n  自分のものでなければ、すぐ forget してください")
        return 0
    if result.outcome is PairOutcome.ALREADY_PAIRED:
        print("もうペアリング済みです。やり直すなら --force を付けてください")
        return 0
    print(f"✗ ペアリングできませんでした: {result.sdk_token_problem or result.outcome.value}")
    return 1


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("action", choices=["pair", "forget"])
    p.add_argument("--dir", required=True, help="状態のフォルダ")
    p.add_argument("-v", "--verbose", action="store_true", help="接続の記録を出す")
    p.add_argument("--force", action="store_true", help="ペアリングし直す")
    a = p.parse_args()
    logging.basicConfig(level=logging.INFO if a.verbose else logging.ERROR, format="  [%(name)s] %(message)s")
    os.environ["MUSEGADGET_STATE_DIR"] = a.dir
    try:
        if a.action == "pair":
            return do_pair(a.force)
        config.forget_owner()
        (config.state_dir() / config.SDK_TOKEN_FILE).unlink(missing_ok=True)
        print("消しました。Muse アプリの 設定 → Devices からも karakuri を外してください")
        return 0
    except tls.TrustStoreError as e:
        print(f"✗ {e}")
        return 1
    except KeyboardInterrupt:
        print("\nやめました")
        return 130


if __name__ == "__main__":
    sys.exit(main())
