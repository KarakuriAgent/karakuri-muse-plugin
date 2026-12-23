# karakuri-muse-plugin

持ち主の Meta Muse を、[karakuri](https://github.com/KarakuriAgent/karakuri) の Bot の 1 人として、いつもの画面で話せるようにする外部プラグインです。

- Bot ごとに Muse のサイドチャットが 1 つでき、返事は届いた分から出ます
- Muse に送るのは、あなたが書いた本文だけです。予定・外からの知らせ・ほかの Bot の依頼・記憶の更新は送りません
- Muse が休んでいたら発言を 15 分まで預かり、起きたら自動で送ります。待っている間は、画面で止めれば取り消せます

設計は [docs/design.md](docs/design.md) にあります。

> 本物の Muse との会話は、まだ確かめている途中です。

## 要るもの

- karakuri を動かしている Mac（ペアリングに Bluetooth を使います）と [uv](https://docs.astral.sh/uv/)
- スマホの Muse アプリと、[Muse の SDK トークン](https://gadgets.muse.ai/settings/sdk-tokens)（自分で作ります。個人の非商用の利用に限られます）

## 入れ方

1. 設定の「プラグイン」で、このリポジトリを導入します
2. 設定の「Muse」に出るコマンドをターミナルで実行し、スマホの Muse アプリの「設定 → Devices → ＋」で `MG-mac` を選びます（先に「Developer mode」の **Allow community devices** をオン）
3. 同じ画面の値で、設定の「モデル」にプロバイダーとモデルを足します。`compat` も忘れずに入れてください
4. Bot を作り、モデルにそれを選びます。道具は割り当てません

## Muse が休んでいるとき

Muse は、しばらく使わないと休みます。SDK は起こす要求を送りますが、今は Meta のサーバーが機器からの要求を受け付けていません（[SDK の issue 701](https://github.com/meta/muse-gadget-sdk/issues/701)）。

設定の「**Muse が休んでいるときに実行するコマンド**」を入れておくと、送りたい発言があるのに Muse が休んでいるとき、1 回だけ実行します。必要に応じて、通知を送るなどの処理に使えます。発言の中身はコマンドに渡しません。

## 知っておくこと

- Bot の指示・karakuri の記憶・道具・承認は、Muse には効きません。Muse は自分の記憶と権限で動きます
- どの Bot から話しても同じ Muse です。会話は分かれても、Muse の記憶は共通の可能性があります
- Muse への記憶の更新は断るので、karakuri の画面では失敗として残ります
- 送った文は Meta に渡ります

## 開発

```sh
npm install
npm run typecheck
npm test
python3 proto/try_chat.py   # 本物の Muse と話す（利用枠を少し使う）
```

karakuri のリポジトリが隣（`../karakuri`）にある前提です。
