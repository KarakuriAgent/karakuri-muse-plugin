# karakuri-muse-plugin

Meta の Muse を [karakuri](https://github.com/KarakuriAgent/karakuri) につなぐ外部プラグインです。1 回のペアリングで、次の 2 つを使えるようにします。

- **Bot**：Muse を karakuri の Bot の 1 人として、いつもの画面で話す
- **ネットワーク**：ほかの Bot から、Muse ネットワークの相手への連絡を自分の Muse に頼む（既定はオフ）

プラグイン本体はまだありません。Mac を Muse とペアリングして、つながるかを試すスクリプトが `proto/` にあります（`uv run proto/muse_probe.py --help`）。設計と試した結果は [docs/design.md](docs/design.md) にあります。
