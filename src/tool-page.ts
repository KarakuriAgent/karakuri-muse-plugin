// 設定の「Muse」のうち、Muse に使わせる道具の欄
import type { PluginBotSummary, UiActionRequest, UiBlock } from "@karakuri/plugin-sdk";
import { kb, type MuseTools } from "./tools.js";

const OPEN = "tools-open:";
const TURN = "tool:";
const ALL = "tools-all:";
const NONE = "tools-none:";
type Choice = Awaited<ReturnType<MuseTools["choices"]>>[number];
const muted = (text: string): UiBlock => ({ type: "text", text, style: "muted" });

export class ToolPage {
  /** 開いている提供元 */
  private open: string | undefined;

  async blocks(tools: MuseTools, bots: PluginBotSummary[]): Promise<UiBlock[]> {
    const list = await tools.choices();
    const groups = new Map<string, typeof list>();
    for (const t of list) groups.set(t.provider, [...(groups.get(t.provider) ?? []), t]);
    const size = tools.registered();
    const problem = tools.problem();
    const gone = tools.missing(list);
    const { mode, botId } = tools.approval();
    const fixed = bots.find((b) => b.id === botId);
    const on = list.filter((t) => t.on).length;
    return [
      {
        type: "card",
        title: "4. Muse に使わせる道具（任意）",
        blocks: [
          muted("選んだ karakuri の道具を、Muse が呼べるようにします。どの会話の Muse からも呼べ、結果は Meta に渡ります。最初は、どの道具も呼ばれるたびに承認が要ります。許可や自動判定は、下の「道具の権限と承認」で決めます。"),
          { type: "stats", items: [{ label: "使う道具", value: `${on} 個` }, ...(size ? [{ label: "登録サイズ", value: `${kb(size.bytes)} / ${kb(size.limit)} KB` }] : [])] },
          ...(problem ? [{ type: "text" as const, text: problem }] : []),
          ...(on && (!fixed || !fixed.allowed) ? [{ type: "text" as const, text: fixed ? `承認を出す Bot「${fixed.name}」が許可されていません。下の「使ってよい Bot」に足してください` : "承認を出す Bot が決まっていません。決めるまで、承認が要る道具は動かないことがあります" }] : []),
          ...(gone.length ? [muted(`今は見つからない道具：${gone.join("、")}`), { type: "buttons" as const, buttons: [{ label: "見つからないものを外す", action: "tools-gone" }] }] : []),
          ...this.groups(groups),
          {
            type: "form",
            id: "approval",
            fields: [
              { name: "mode", label: "承認のカードを出す先", type: "select", options: [{ value: "talking", label: "Muse と話している Bot（分からなければ、下の Bot）" }, { value: "fixed", label: "いつも下の Bot" }] },
              { name: "botId", label: "決めた Bot", type: "select", options: [{ value: "", label: "選んでください" }, ...bots.map((b) => ({ value: b.id, label: b.allowed ? b.name : `${b.name}（許可されていません）` }))] },
            ],
            values: { mode, botId },
            submit: { label: "保存", action: "approval" },
          },
        ],
      },
      // 本体が描く。ここで決めたことは karakuri が持ち、このプラグインからは変えられない
      { type: "toolAccess", tools: list.filter((t) => t.on).map((t) => t.name) },
    ];
  }

  /** 提供元の一覧。開いたものの道具は、押した行のすぐ下に出す（一覧の最後だと、開いたことに気づけない） */
  private groups(groups: Map<string, Choice[]>): UiBlock[] {
    const names = [...groups.keys()];
    const row = (name: string) => {
      const ts = groups.get(name)!;
      const on = ts.filter((t) => t.on).length;
      return { title: `${this.open === name ? "▼" : "▶"} ${name}`, subtitle: this.open === name ? "押すと閉じます" : "押すと道具を選べます", badge: { text: `${on} / ${ts.length}`, tone: on ? ("green" as const) : ("zinc" as const) }, action: OPEN + name };
    };
    const rows = (ns: string[]): UiBlock[] => (ns.length ? [{ type: "list", items: ns.map(row) }] : []);
    const at = this.open === undefined ? -1 : names.indexOf(this.open);
    if (at < 0) return rows(names);
    const name = names[at]!;
    return [
      ...rows(names.slice(0, at + 1)),
      {
        type: "card",
        title: `${name} の道具（押すとオン・オフ）`,
        blocks: [
          {
            type: "list",
            items: groups.get(name)!.map((t) => ({
              title: t.label ?? t.name,
              subtitle: t.blocked ?? (t.description.length > 120 ? `${t.description.slice(0, 120)}…` : t.description),
              badge: t.on ? { text: "オン", tone: "green" } : t.blocked ? { text: "使えません", tone: "amber" } : { text: "オフ", tone: "zinc" },
              ...(t.blocked && !t.on ? {} : { action: TURN + t.name }),
            })),
          },
          { type: "buttons", buttons: [{ label: "すべてオン", action: ALL + name }, { label: "すべてオフ", action: NONE + name }] },
        ],
      },
      ...rows(names.slice(at + 1)),
    ];
  }

  /** この欄の操作でなければ undefined。問題があれば error */
  async action(req: UiActionRequest, tools: MuseTools): Promise<{ toast?: string; error?: string } | undefined> {
    const a = req.action;
    const after = (p: string) => (a.startsWith(p) ? a.slice(p.length) : undefined);
    const turn = async (names: string[], on: boolean) => {
      const error = await tools.turn(names, on);
      return error ? { error } : { toast: on ? "オンにしました" : "オフにしました" };
    };
    const open = after(OPEN);
    if (open !== undefined) {
      this.open = this.open === open ? undefined : open;
      return {};
    }
    if (a === "approval") {
      await tools.setApproval({ mode: req.values?.mode === "fixed" ? "fixed" : "talking", botId: String(req.values?.botId ?? "") });
      return { toast: "保存しました" };
    }
    const list = await tools.choices();
    if (a === "tools-gone") return turn(tools.missing(list), false);
    const name = after(TURN);
    if (name !== undefined) return turn([name], !list.find((t) => t.name === name)?.on);
    const all = after(ALL);
    if (all !== undefined) return turn(list.filter((t) => t.provider === all && !t.blocked).map((t) => t.name), true);
    const none = after(NONE);
    if (none !== undefined) return turn(list.filter((t) => t.provider === none).map((t) => t.name), false);
    return undefined;
  }
}
