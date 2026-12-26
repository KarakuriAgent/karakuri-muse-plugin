// Muse から届いた型を、会話に出す形に直す。新しい型に対応するときは、ここに足す
import type { PluginBlock, PluginCard } from "@karakuri/plugin-sdk";

/** 会話に出す形。choices は、カードに答えのボタンとして並ぶ選択肢 */
export interface View {
  text: string;
  card?: PluginCard;
  choices?: string[];
  /** 発言ではなく、システムのお知らせとして出す。どのチャットにも同じものが届くので、メインチャットの Bot にだけ出す */
  notice?: true;
  /** お知らせのうち、届いたチャットだけのもの。メインチャットに回さない */
  here?: true;
}
/** quiet は会話に出さないもの、raw は知らないもの（届いたまま出す） */
export type Shown = View | "quiet" | "raw";

/** Muse の中の画像を取り寄せる。取れなければ undefined */
export type FetchImage = (path: string) => Promise<string | undefined>;
/** Muse の中のファイルを base64 で取り寄せる。取れなければ undefined */
export type FetchFile = (path: string) => Promise<string | undefined>;

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : {});
const list = (v: unknown): Obj[] => (Array.isArray(v) ? v.map(obj) : []);
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const pathOf = (v: unknown): string => str(v).replace(/^sandbox:\/\//, "");

/** 中身を見て、会話に出さなくてよいと分かったもの。設定の画面で件数だけ見られる */
const QUIET = new Set([
  "model_lock.updated", "service.notice", "sessions.updated", "chat.seen", "node.connected", "node.disconnected",
  "peer.contact_updated", "peer.grant_updated", "task.status:pending_init",
  // 確認が起きた・済んだという知らせ。中身は approvals.snapshot で届き、そちらをカードにする
  "agent.status:needs_approval", "task.status:pending_user_confirmation", "task.status:background_pending_user_confirmation", "task.status:user_confirmed",
]);
const MAX_NOTICE = 2_000;
/** これより大きいと、base64 が Node の文字列の限界（約 512 MB）を超えて落ちる。橋の MAX_FILE と同じ */
const MAX_FILE = 350 * 1024 * 1024;

/** 会話に出さなくてよいもの */
const isQuiet = (type: string, payload: Obj): boolean =>
  QUIET.has(type) ||
  // 確認が要るという知らせは、確認そのものがカードで出る。kind が空のものは、中身が何もない
  (type === "peer.activity_added" && ["confirm_needed", ""].includes(payload.kind as string)) ||
  // リアクションを外した
  (type === "reactions.updated" && Array.isArray(payload.reactions) && !payload.reactions.length);

/** 知っておけば足りる出来事。失敗や切断など、ほかの中身は届いたまま出す */
function noticeOf(type: string, payload: Obj): string | undefined {
  if (type === "goal.updated") {
    const goal = obj(payload.goal);
    const [title, summary] = [str(goal.title), str(goal.summary)];
    if (goal.status === "active" && title) return `${str(goal.emoji) || "🎯"} 目標の更新「${title}」${summary ? `\n${summary}` : ""}`.slice(0, MAX_NOTICE);
  }
  if (type === "tasks.updated" && payload.kind === "runs" && str(payload.job_id)) {
    if (payload.status === "running") return `⏱ 定期の作業を始めました：${str(payload.job_id)}`;
    if (payload.status === "succeeded") return `⏱ 定期の作業が終わりました：${str(payload.job_id)}`;
  }
  // Muse アプリの読み物ができた・中身が変わった合図。本文は入っていない
  const feed = type === "feed.updated" && { edition_published: "が新しくなりました", units_changed: "の中身が変わりました" }[str(payload.kind)];
  if (feed) return `📰 Muse アプリのフィード${feed}${str(payload.local_date) ? `（${str(payload.local_date)}）` : ""}`;
  if (type === "connectors.updated" && payload.status === "connected") return `🔌 ${str(payload.provider) || "サービス"} と連携しました`;
  if (type === "peer.activity_added" && payload.kind === "connected") return "🤝 ほかの Muse とつながりました";
  // だれからかは入っていない。本文は pairing_launcher のカードで出る
  if (type === "peer.activity_added" && payload.kind === "invitation_received") return "🤝 つながりの申し込みが届きました";
  // 何を、どちらから送ったかは入っていない
  if (type === "peer.activity_added" && payload.kind === "file_shared") return "📎 ほかの Muse とファイルを共有しました";
  if (type === "peer.activity_added" && payload.kind === "link_shared") return "🔗 ほかの Muse とリンクを共有しました";
  if (type === "peer.activity_added" && payload.kind === "space_shared") return "🗂 ほかの Muse とスペースを共有しました";
  return undefined;
}

/** 答え終わった選択肢。answer は、並んでいた中から選んだもの */
export function closedChoices(choices: string[], answer?: string): PluginCard {
  return { blocks: [{ type: "choices", options: choices, ...(answer ? { answer } : {}), closed: true }] };
}

/** 0.4 が自前で組んでいた選択肢を、本体の選択肢に直す。選択肢のカードでなければ undefined */
export function renewChoices(card: PluginCard | undefined): PluginCard | undefined {
  const [a, b] = card?.blocks ?? [];
  if (a?.type === "text" && b?.type === "text" && card!.blocks.length === 2 && a.text.split("\n").every((l) => l.startsWith("・"))) {
    const answer = /^「([^]+)」と答えました$/.exec(b.text)?.[1];
    if (answer || b.text === "この選択肢は、もう過ぎています") return closedChoices(a.text.split("\n").map((l) => l.slice(1)), answer);
  }
  if (a?.type === "buttons" && card!.blocks.length === 1 && a.buttons.every((x) => (x as { say?: true }).say)) return { ...card, blocks: [{ type: "choices", options: a.buttons.map((x) => x.label) }] };
  return undefined;
}

/** 選択肢などの場所を示す、Muse の中の目印 */
export const withoutMarks = (text: string) => text.replace(/\s*\[\[hatch_widget:[^\]\n]*\]\]/g, "").trim();

/** 名前の前後に付く、文字の向きの制御文字を除く */
const plain = (v: unknown) => str(v).replace(/[\u2066-\u2069]/g, "");

async function widget(w: Obj, image: FetchImage, file: FetchFile): Promise<View | undefined> {
  const data = obj(w.data);
  if (w.kind === "option") {
    // 押すと文字がそのまま発言になる。karakuri の上限を超えるものがあれば、選択肢にしない
    const choices = [...new Set((Array.isArray(data.options) ? data.options : []).map(str))].filter(Boolean);
    if (!choices.length || choices.some((c) => c.length > 200)) return undefined;
    return { text: `選択肢：${choices.join(" / ")}`, choices, card: { waiting: true, blocks: [{ type: "choices", options: choices }] } };
  }
  if (w.kind === "external_link") {
    const url = str(data.url);
    if (!/^https?:\/\/[^\s<>]+$/.test(url)) return undefined;
    const label = /^\[([^\]]+)\]\(/.exec(str(data.fallback_text) || str(w.fallback_text))?.[1];
    return { text: label ? `[${label}](<${url}>)` : url };
  }
  if (w.kind === "shared_space") {
    const [title, sender] = [plain(data.title), plain(data.sender_name)];
    return title ? { text: `🗂 スペース「${title}」${sender ? `（${sender}）` : ""}\nMuse アプリで開けます` } : undefined;
  }
  if (w.kind === "pairing_launcher") {
    // つながりの申し込み。答えが出たかは届かないので、返事待ちの印は付けない
    const [body, url] = [plain(data.body), str(data.invitation_url)];
    if (data.action !== "accept" || !body || !/^https:\/\/muse\.ai\/[^\s<>]+$/.test(url)) return undefined;
    return { text: body, card: { title: "つながりの申し込み", blocks: [{ type: "markdown", text: `karakuri からは答えられません。[Muse を開いて確認する](<${url}>)` }] } };
  }
  if (w.kind === "image") {
    const images = list(data.images);
    if (!images.length) return undefined;
    const names = images.map((i) => str(i.label) || "画像");
    const blocks = await Promise.all(images.map(async (i, n) => picture(await image(pathOf(i.path)), names[n]!)));
    return { text: names.map((n) => `画像：${n}`).join("\n"), card: { blocks } };
  }
  if (w.kind === "file" || w.kind === "video" || w.kind === "audio") {
    const [kind, files] = w.kind === "video" ? ["動画", list(data.videos)] : w.kind === "audio" ? ["音声", data.audio ? [obj(data.audio)] : []] : ["ファイル", [...list(data.files), ...(data.file ? [obj(data.file)] : [])]];
    if (!files.length) return undefined;
    const names = files.map((f) => str(f.label) || pathOf(f.path).split("/").at(-1) || kind);
    const blocks = await Promise.all(
      files.map(async (f, n): Promise<PluginBlock> => {
        const size = typeof f.byte_len === "number" ? f.byte_len : 0;
        if (size > MAX_FILE) return { type: "text", text: `「${names[n]!}」は大きいため（${Math.ceil(size / 1024 / 1024)} MB）、ここには出せません。Muse アプリで見てください`, style: "muted" };
        const body = await file(pathOf(f.path));
        return body === undefined ? lost(names[n]!) : { type: "file", name: withExtension(names[n]!, pathOf(f.path)), ...(str(f.mime) ? { mimeType: str(f.mime) } : {}), data: body };
      }),
    );
    return { text: names.map((n) => `${kind}：${n}`).join("\n"), card: { blocks } };
  }
  return undefined;
}

/** 動画と音声の名前は見出しで、拡張子がない。保存したときに開けるよう、元のファイルのものを足す */
const withExtension = (name: string, path: string) => (/\.[A-Za-z0-9]{1,8}$/.test(name) ? name : name + (/\.[A-Za-z0-9]{1,8}$/.exec(path)?.[0] ?? ""));
const lost = (name: string): PluginBlock => ({ type: "text", text: `「${name}」は取り寄せられませんでした。Muse アプリで見てください`, style: "muted" });
const picture = (url: string | undefined, alt: string): PluginBlock =>
  url ? { type: "image", url, alt } : lost(alt);

/** いくつかの形を 1 つの発言にまとめる */
export function merge(views: View[]): View {
  const cards = views.flatMap((v) => (v.card ? [v.card] : []));
  const choices = views.flatMap((v) => v.choices ?? []);
  return {
    text: views.map((v) => v.text).filter(Boolean).join("\n\n"),
    ...(cards.length ? { card: { ...(cards[0]!.title ? { title: cards[0]!.title } : {}), blocks: cards.flatMap((c) => c.blocks), ...(cards.some((c) => c.waiting) ? { waiting: true } : {}) } } : {}),
    // 質問が 2 つ以上なら、どれに答えたか見分けられないので、閉じるのは本体に任せる
    ...(views.filter((v) => v.choices).length === 1 ? { choices } : {}),
    ...(views.length && views.every((v) => v.notice) ? { notice: true as const } : {}),
  };
}

const reactionsOf = (payload: Obj) => list(payload.reactions).map((r) => str(r.emoji));

/** 発言に付いたリアクションの今の並び。リアクションの知らせでなければ undefined */
export function reactionsIn(type: string, data: unknown): string[] | undefined {
  const payload = obj(obj(data).payload);
  return type === "reactions.updated" && Array.isArray(payload.reactions) ? reactionsOf(payload).filter(Boolean) : undefined;
}

/** 承認のほかの型。type は橋が付けた名前 */
export async function show(type: string, data: unknown, image: FetchImage, file: FetchFile): Promise<Shown> {
  const payload = obj(obj(data).payload);
  if (isQuiet(type, payload)) return "quiet";
  const notice = noticeOf(type, payload);
  if (notice) return { text: notice, notice: true };
  // 付いた発言が karakuri にあれば、そちらに付ける（spoken.ts）
  if (type === "reactions.updated") {
    const emoji = reactionsOf(payload);
    if (emoji.length && emoji.every(Boolean)) return { text: `${emoji.join(" ")} リアクションが付きました`.slice(0, MAX_NOTICE), notice: true, here: true };
  }
  if (type === "delta.presentation") return (await widget(payload, image, file)) ?? "raw";
  if (Array.isArray(payload.widgets) && payload.widgets.length) {
    const views = await Promise.all(list(payload.widgets).map((w) => widget(w, image, file)));
    return views.every((v): v is View => !!v) ? merge(views) : "raw";
  }
  // ほかの Muse とのやりとりに付く札。文字の発言に付いているだけなので、文字だけで足りる
  if (type === "message+action" && obj(payload.metadata).display_tag) return "quiet";
  return "raw";
}

// ── 確認（承認） ──────────────────────────────

export interface Approval {
  id: string;
  /** 確認が起きたチャット */
  scope: string;
  pending: boolean;
  data: Obj;
}

/** 承認の知らせの中身。full なら、待っているものがすべて入っている。読めなければ undefined */
export function approvalsIn(type: string, data: unknown): { full: boolean; items: Approval[] } | undefined {
  if (!type.startsWith("approval")) return undefined;
  const p = obj(obj(data).payload);
  const read = (a: Obj, pending: boolean): Approval[] => (str(a.approval_id) ? [{ id: str(a.approval_id), scope: str(obj(a.scope).session_scope_id), pending, data: a }] : []);
  if (Array.isArray(p.pending_approvals)) {
    return { full: true, items: [...list(p.pending_approvals).flatMap((a) => read(a, true)), ...list(p.recent_approvals).flatMap((a) => read(a, false))] };
  }
  const one = p.approval ? obj(p.approval) : p;
  const status = str(one.status);
  const items = status ? read(one, status === "pending") : [];
  // 待っているのに何の確認か分からないものは、届いたまま出す
  return items.length && (!items[0]!.pending || one.display) ? { full: false, items } : undefined;
}

/** 前の版が長さで切った承認の知らせから、読み切れる「待っている確認」だけを取り出す */
export function cutApprovals(json: string): Approval[] {
  const head = '"pending_approvals": [';
  const from = json.indexOf(head);
  if (from < 0) return [];
  const found: unknown[] = [];
  let depth = 0;
  let start = 0;
  let quoted = false;
  for (let i = from + head.length; i < json.length; i++) {
    const c = json[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === "{" || c === "[") {
      if (depth++ === 0) start = i;
    } else if (c === "}" || c === "]") {
      if (depth === 0) break; // 待っているものの終わり
      if (--depth === 0) found.push(JSON.parse(json.slice(start, i + 1)));
    }
  }
  return approvalsIn("approvals.snapshot", { payload: { pending_approvals: found } })!.items;
}

const titleOf = (d: Obj) => str(d.card_title) || str(d.summary_title) || str(obj(d.permission_question).text) || str(d.display_name) || "内容の分からない確認";

async function details(d: Obj, image: FetchImage): Promise<PluginBlock[]> {
  const out: PluginBlock[] = [];
  const about = str(d.action_description);
  if (about && about !== titleOf(d)) out.push({ type: "text", text: about });
  const doc = obj(d.request_preview_document);
  for (const b of list(doc.blocks)) {
    if (b.type === "fields") out.push({ type: "table", columns: ["項目", "内容"], rows: list(b.rows).map((r) => [str(r.label), str(r.value)]) });
    else if (b.type === "text") out.push({ type: "text", text: [str(b.label), str(b.text)].filter(Boolean).join("\n") });
    else if (b.type === "attachments") {
      for (const i of list(b.items)) {
        const name = str(i.file_name) || "ファイル";
        out.push(i.kind === "image" ? picture(await image(pathOf(obj(i.resource).url)), name) : { type: "text", text: `添付：${name}` });
      }
    } else out.push({ type: "text", text: "ここに出せない内容があります。Muse アプリで確かめてください", style: "muted" });
  }
  if (doc.truncated === true) out.push({ type: "text", text: "内容が途中で切れています。全部は Muse アプリで見てください", style: "muted" });
  return out;
}

export async function approvalView(a: Approval, image: FetchImage): Promise<View> {
  const d = obj(a.data.display);
  const title = titleOf(d);
  return {
    text: `Muse が確認を求めています：${title}`,
    card: { title, waiting: true, blocks: [...(await details(d, image)), { type: "markdown", text: "karakuri からは答えられません。[Muse を開いて答える](https://muse.ai/)" }] },
  };
}

/** 答えが出た後の形。a がなければ、答えのないまま一覧から消えたもの */
export function settledView(title: string, a?: Approval): View {
  const d = obj(a?.data.display);
  const status = str(a?.data.status);
  const result = !a
    ? "もう待っていません（期限切れか、取り消し）"
    : ({ approved: "許可しました", denied: "断りました", rejected: "断りました", expired: "期限が切れました", cancelled: "取り消されました" }[status] ?? `結果：${str(d.outcome_label) || status || "不明"}`);
  return { text: `Muse の確認：${title}（${result}）`, card: { title, blocks: [{ type: "text", text: result, style: "muted" }] } };
}

export const approvalTitle = (a: Approval) => titleOf(obj(a.data.display));
