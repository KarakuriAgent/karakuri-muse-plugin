import type { PluginPageHandler, UiActionRequest, UiBlock, UiPage, UiTone } from "@karakuri/plugin-sdk";
import type { MuseApp } from "./app.js";
import { parseConfig } from "./config.js";
import type { MuseState } from "./connection.js";
import { MODEL_ID } from "./server.js";

const STATE: Record<MuseState, [string, UiTone]> = {
  stopped: ["止まっています", "zinc"],
  starting: ["準備中", "blue"],
  unpaired: ["まだペアリングしていません", "amber"],
  connecting: ["つないでいます", "blue"],
  asleep: ["Muse が休んでいます", "amber"],
  connected: ["つながっています", "green"],
  error: ["動いていません", "red"],
};

const muted = (text: string): UiBlock => ({ type: "text", text, style: "muted" });

export function settingsPage(app: () => MuseApp | undefined): PluginPageHandler {
  const render = (showKey = false): UiPage => {
    const a = app();
    if (!a) return { title: "Muse", blocks: [muted("準備中です")] };
    const { config, key, status, waiting, serverError, pairCommand } = a.view();
    const [label, tone] = STATE[status.state];
    const detail = serverError ?? status.error ?? (waiting ? `起きるのを待っている発言：${waiting} 件` : status.muse);
    return {
      title: "Muse",
      refreshSeconds: 10,
      blocks: [
        { type: "list", items: [{ title: "Muse との接続", ...(detail ? { subtitle: detail } : {}), badge: serverError ? { text: "動いていません", tone: "red" } : { text: label, tone } }] },
        {
          type: "card",
          title: "1. ペアリング（最初の 1 回）",
          blocks: [
            {
              type: "markdown",
              text: [
                "1. [SDK トークン](https://gadgets.muse.ai/settings/sdk-tokens)を作ります",
                "2. karakuri を動かしている Mac のターミナルで、下のコマンドを実行します",
                "3. スマホの Muse アプリの「設定 → Devices → Developer mode」で **Allow community devices** をオンにし、「＋」から **MG-mac** を選びます",
                "",
                "```sh",
                pairCommand,
                "```",
              ].join("\n"),
            },
          ],
        },
        {
          type: "card",
          title: "2. モデルの登録（最初の 1 回）",
          blocks: [
            muted("設定の「モデル」で、次の値のプロバイダーとモデルを足し、Bot のモデルに選びます。Bot に道具は割り当てません。"),
            {
              type: "table",
              columns: ["項目", "値"],
              rows: [
                ["プロバイダーの種類", "openai-completions"],
                ["URL", `http://127.0.0.1:${config.port}/v1`],
                ["API キー", showKey ? key : "（下のボタンで表示）"],
                ["モデル ID", MODEL_ID],
                ["compat", '{"sendSessionAffinityHeaders": true}'],
              ],
            },
            { type: "buttons", buttons: [showKey ? { label: "API キーを隠す", action: "hide" } : { label: "API キーを表示", action: "show" }] },
          ],
        },
        {
          type: "form",
          id: "config",
          fields: [
            {
              name: "sleepCommand",
              label: "Muse が休んでいるときに実行するコマンド（任意）",
              type: "text",
              hint: "送りたい発言があるのに Muse が休んでいるとき、1 回だけ実行します。必要に応じて、通知を送るなどの処理に使えます",
            },
            { name: "port", label: "ポート", type: "number", hint: "変えたら、プロバイダーの URL も直してください" },
            { name: "uv", label: "uv の場所", type: "text", hint: "空なら自動で探します" },
          ],
          values: { ...config },
          submit: { label: "保存", action: "save" },
        },
        muted("Muse に送るのは、あなたが書いた本文だけです。送った文は Meta に渡ります。Bot の指示・karakuri の記憶・道具は、Muse には効きません。"),
      ],
    };
  };
  return {
    render: () => render(),
    async action(req: UiActionRequest) {
      if (req.action === "show") return render(true);
      const a = app();
      if (req.action !== "save" || !a) return render();
      const c = parseConfig(req.values ?? {});
      if (typeof c === "string") return { ...render(), toast: { text: c, kind: "error" } };
      await a.save(c);
      return { ...render(), toast: { text: "保存しました", kind: "success" } };
    },
  };
}
