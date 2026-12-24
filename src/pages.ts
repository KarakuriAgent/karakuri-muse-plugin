import type { PluginPageHandler, UiActionRequest, UiBlock, UiPage, UiTone } from "@karakuri/plugin-sdk";
import type { MuseApp } from "./app.js";
import { parseConfig } from "./config.js";
import type { MuseState } from "./connection.js";
import { MAX_ADDED } from "./chats.js";
import { ToolPage } from "./tool-page.js";

const REMOVE = "remove:";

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
  const toolPage = new ToolPage();
  const render = async (showKey = false): Promise<UiPage> => {
    const a = app();
    if (!a) return { title: "Muse", blocks: [muted("準備中です")] };
    const { config, key, status, waiting, serverError, postProblem, chats, pairCommand } = a.view();
    const bots = await a.botList();
    const tools = a.tools();
    const toolBlocks = tools ? await toolPage.blocks(tools, bots).catch((): UiBlock[] => [muted("道具の一覧を読めませんでした")]) : [];
    const odd = Object.entries((await a.odd()).types).sort((x, y) => y[1].at - x[1].at);
    const botName = (id: string) => bots.find((b) => b.id === id)?.name ?? id;
    const [label, tone] = STATE[status.state];
    const detail = serverError ?? status.error ?? (waiting ? `起きるのを待っている発言：${waiting} 件` : status.muse);
    return {
      title: "Muse",
      refreshSeconds: 10,
      blocks: [
        { type: "list", items: [{ title: "Muse との接続", ...(detail ? { subtitle: detail } : {}), badge: serverError ? { text: "動いていません", tone: "red" } : { text: label, tone } }] },
        ...(postProblem ? [{ type: "text" as const, text: `Muse からの発言を出せていません：${postProblem}` }] : []),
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
            muted("設定の「モデル」で、次の値のプロバイダーとモデルを足し、Bot のモデルに選びます。モデル ID は、下の「会話」のものを、一覧から選びます。手で入力するときは compat も入れ、画像入力をオンにしてください。道具は、下の「道具の権限と承認」で、そのプロバイダーを選ぶとここだけで決められます。"),
            {
              type: "table",
              columns: ["項目", "値"],
              rows: [
                ["プロバイダーの種類", "openai-completions"],
                ["URL", `http://127.0.0.1:${config.port}/v1`],
                ["API キー", showKey ? key : "（下のボタンで表示）"],
                ["モデル ID", chats.map((c) => c.id).join("、")],
                ["compat", '{"sendSessionAffinityHeaders": true}'],
              ],
            },
            { type: "buttons", buttons: [showKey ? { label: "API キーを隠す", action: "hide" } : { label: "API キーを表示", action: "show" }] },
          ],
        },
        {
          type: "card",
          title: "3. 会話",
          blocks: [
            muted("モデル 1 つが、Muse のチャット 1 つにつながります。会話を足すと、別のサイドチャットにつながるモデルが増えます。Muse が自分から言ったことは、そのモデルで最後に話した Bot に出ます（下の「使ってよい Bot」で、その Bot の許可が要ります）。"),
            ...chats.flatMap((c): UiBlock[] => [
              { type: "list", items: [{ title: c.name, subtitle: `モデル ID：${c.id}\n${c.botId ? `届け先：${botName(c.botId)}` : "まだ話していません"}` }] },
              ...(c.chat ? [{ type: "buttons" as const, buttons: [{ label: "外す", action: REMOVE + c.id, confirm: `「${c.name}」を外しますか？ Muse 側の会話は残りますが、karakuri からはつなげなくなります` }] }] : []),
            ]),
            ...(chats.length <= MAX_ADDED
              ? [{ type: "form" as const, id: "chat", fields: [{ name: "name", label: "足す会話の名前", type: "text" as const }], submit: { label: "会話を足す", action: "add" } }]
              : []),
          ],
        },
        ...toolBlocks,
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
        ...(odd.length
          ? [
              {
                type: "card" as const,
                title: "文字のほかに届いたもの",
                blocks: [
                  muted("Muse から来た、ふつうの文字の発言ではないものの件数です。対応しているものは会話にカードで出し、知らないものは届いたデータをそのまま出します。会話に要らないと分かったもの（モデルの状態など）は、ここで数えるだけです。"),
                  { type: "table" as const, columns: ["型", "件数", "最後に来た日時"], rows: odd.map(([t, v]) => [t, String(v.count), new Date(v.at).toLocaleString("ja-JP")]) },
                ],
              },
            ]
          : []),
        muted("Bot「Muse」との会話で Muse に送るのは、あなたが書いた本文だけです。送った文は Meta に渡ります。Bot の指示と karakuri の記憶は、Muse には効きません。"),
      ],
    };
  };
  return {
    render: () => render(),
    async action(req: UiActionRequest) {
      if (req.action === "show") return render(true);
      const a = app();
      const tools = a?.tools();
      const done = tools && (await toolPage.action(req, tools));
      if (done) {
        const toast = done.error ? { text: done.error, kind: "error" as const } : done.toast ? { text: done.toast, kind: "success" as const } : undefined;
        return { ...(await render()), ...(toast ? { toast } : {}) };
      }
      if (a && req.action.startsWith(REMOVE)) await a.removeChat(req.action.slice(REMOVE.length));
      if (a && req.action === "add") {
        const name = String(req.values?.name ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
        if (!name) return { ...(await render()), toast: { text: "名前を入れてください", kind: "error" } };
        const c = await a.addChat(name);
        return { ...(await render()), toast: { text: `足しました。設定の「モデル」に ${c.id} を登録してください`, kind: "success" } };
      }
      if (req.action !== "save" || !a) return render();
      const c = parseConfig(req.values ?? {});
      if (typeof c === "string") return { ...(await render()), toast: { text: c, kind: "error" } };
      await a.save(c);
      return { ...(await render()), toast: { text: "保存しました", kind: "success" } };
    },
  };
}
