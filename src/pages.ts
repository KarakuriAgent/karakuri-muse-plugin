import type { PluginPageHandler, UiActionRequest, UiBlock, UiPage, UiTone } from "@karakuri/plugin-sdk";
import type { MuseApp } from "./app.js";
import { parseConfig } from "./config.js";
import type { MuseState } from "./connection.js";
import { STATE_LABEL } from "./network.js";
import { MODEL_ID } from "./server.js";

const STOP = "relay-stop:";

/** Muse に覚えてもらう文。README にも同じものを載せる */
export const MEMORY_TEXT = [
  "Muse ネットワークで相手からメッセージが届いたら、返事をする前に、",
  "機器 karakuri のコマンド karakuri.deliver を呼んで私に知らせる。",
  "contact に相手の名前、text に相手の文をそのまま入れる。",
  "私が頼むまで、相手に返事をしない。返事をしたときは、もう一度呼び、",
  "contact に相手の名前、reply に返した文をそのまま入れる。",
  "[karakuri からの取り次ぎの依頼] への返事は、karakuri.report で知らせる。",
  "コマンドを呼べないときは、メインチャットで知らせる。",
].join("\n");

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
  const render = async (showKey = false): Promise<UiPage> => {
    const a = app();
    if (!a) return { title: "Muse", blocks: [muted("準備中です")] };
    const { config, key, status, waiting, serverError, postProblem, pairCommand } = a.view();
    const bots = await a.botList();
    const relays = a.relays().slice(0, 10);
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
            {
              name: "mainChat",
              label: "Muse のメインチャットで話す",
              type: "boolean",
              hint: "オンにすると、Muse アプリと同じ会話の続きになります。会話を最初からにしても Muse 側は続きのままで、アプリであなたが送った文は karakuri には出ません。オフなら、Bot ごとに別のサイドチャットで話します",
            },
            {
              name: "postTo",
              label: "Muse が自分から言ったことを出す Bot",
              type: "select",
              options: [{ value: "", label: "出さない" }, ...bots.map((b) => ({ value: b.id, label: b.name }))],
              hint: "Muse のメインチャットなどで Muse から話しかけてきたものを、選んだ Bot の発言として出します。Muse をモデルにした Bot を選び、設定の「プラグイン」でその Bot を許可してください",
            },
            { name: "network", label: "Muse ネットワークの取り次ぎを使う", type: "boolean", hint: "ほかの Bot が、道具「muse_network」で、つながっている相手への伝言をあなたの Muse に頼めるようになります" },
            { name: "senderName", label: "伝言で名乗る名前（任意）", type: "text", hint: "入れると、相手への伝言の先頭に「（名前）からのメッセージです。」と付きます。承認カードの文面には出ません" },
            { name: "fromSchedule", label: "予定から始まったときも、取り次ぎを許す", type: "boolean" },
            { name: "fromEvents", label: "外からの知らせから始まったときも、取り次ぎを許す", type: "boolean", hint: "本人以外が書いた文をきっかけに、ほかの人へ送られることがあります" },
            { name: "fromChannels", label: "外部チャットから始まったときも、取り次ぎを許す", type: "boolean", hint: "同じく、本人以外の文がきっかけになります" },
            { name: "fromBots", label: "ほかの Bot から始まったときも、取り次ぎを許す", type: "boolean" },
            { name: "port", label: "ポート", type: "number", hint: "変えたら、プロバイダーの URL も直してください" },
            { name: "uv", label: "uv の場所", type: "text", hint: "空なら自動で探します" },
          ],
          values: { ...config },
          submit: { label: "保存", action: "save" },
        },
        {
          type: "card",
          title: "届いたメッセージを知らせてもらう（任意）",
          blocks: [
            muted("知り合いから Muse ネットワークで届いたメッセージと、Muse が返した文を、karakuri に渡してもらうための文です。先に「Muse が自分から言ったことを出す Bot」を選んで保存し、Muse アプリのメモリに貼り付けてください。選んだ Bot に出ます。"),
            { type: "markdown", text: `\`\`\`text\n${MEMORY_TEXT}\n\`\`\`` },
          ],
        },
        ...(config.network
          ? [
              muted(
                "取り次ぎは、最初は毎回あなたの承認が要ります（道具の権限で変えられます）。許可や自動判定にすると、文面を見ないまま送られることがあり、送ったものは取り消せません。Muse が、あなたとのほかの会話で知ったことを相手に伝えるおそれもあります。",
              ),
            ]
          : []),
        ...(relays.length
          ? [
              {
                type: "card" as const,
                title: "取り次ぎの記録",
                blocks: relays.flatMap((r): UiBlock[] => [
                  { type: "list", items: [{ title: `${r.contact}：${r.message.slice(0, 80)}`, subtitle: [STATE_LABEL[r.state], r.text?.slice(0, 200)].filter(Boolean).join("\n") }] },
                  ...(["answered", "failed", "expired"].includes(r.state)
                    ? []
                    : [{ type: "buttons" as const, buttons: [{ label: r.state === "waiting_muse" ? "取り消す" : "待つのをやめる", action: STOP + r.id }] }]),
                ]),
              },
            ]
          : []),
        muted("Bot「Muse」との会話で Muse に送るのは、あなたが書いた本文と、それが返事になる Muse 自身の発言の引用だけです。送った文は Meta に渡ります。Bot の指示・karakuri の記憶・道具は、Muse には効きません。"),
      ],
    };
  };
  return {
    render: () => render(),
    async action(req: UiActionRequest) {
      if (req.action === "show") return render(true);
      const a = app();
      if (a && req.action.startsWith(STOP)) a.relayDesk()?.cancel(req.action.slice(STOP.length));
      if (req.action !== "save" || !a) return render();
      const c = parseConfig(req.values ?? {});
      if (typeof c === "string") return { ...(await render()), toast: { text: c, kind: "error" } };
      await a.save(c);
      return { ...(await render()), toast: { text: "保存しました", kind: "success" } };
    },
  };
}
