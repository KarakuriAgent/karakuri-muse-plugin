// Muse から届いたものを、そのチャットで話している Bot の発言として karakuri の会話に出す
import { createHash } from "node:crypto";
import type { Logger, PluginBotsFacade, PluginKv, PluginPostResult } from "@karakuri/plugin-sdk";
import { type Approval, approvalsIn, approvalTitle, approvalView, closedChoices, cutApprovals, reactionsIn, renewChoices, withoutMarks, type FetchFile, type FetchImage, merge, settledView, show, type View } from "./cards.js";
import { keepOdd, type OddItem } from "./odd.js";

export interface SpokenItem {
  seq: number;
  id: string;
  /** 空なら、文字がなくて出せないもの */
  text: string;
  /** 持ち主の発言。karakuri から送ったものでなければ、本人の発言として出す */
  user?: true;
  /** 持ち主の発言への返事。その発言の番号 */
  to?: string;
  /** Muse アプリで書いた持ち主の発言か、それへの返事 */
  app?: true;
  /** 発言の番号（前置きを除いたもの） */
  ref?: string;
}
/** karakuri から送って Muse が受け付けた発言の番号（ids）と、返事として流せた発言の番号（streamed） */
export interface Mine {
  chat: string | null;
  ids: string[];
  streamed: string[];
}
/** 橋が履歴から選んだもの。chat が null ならメインチャット */
export interface SpokenBatch {
  chat: string | null;
  items: SpokenItem[];
  /** ここまでは見た、という通し番号 */
  last: number;
  /** ふつうの文字の発言ではないもの */
  odd?: OddItem[];
  /** 履歴に残らず、受信にだけ流れたもの */
  live?: OddItem[];
  /** 持ち主の発言。選択肢に答えたかを見分けるのに使う */
  users?: User[];
}

interface User {
  seq: number;
  id?: string | null;
  text: string;
}
/** Muse に送った、karakuri の発言。中身は残さず、見分ける印だけを持つ */
interface Sent {
  hash: string;
  botId: string;
  messageId: string;
}

const RETRY_MS = 10 * 60_000;
const MAX_POST = 32_000;
const MAX_RAW = 30_000;
/** 受信にだけ流れた、知らないものを出す間隔。続けて来ても、1 時間に出せる数を使い切って発言を止めないようにする */
const LIVE_MS = 2 * 60_000;
const CANNOT_SHOW = "（karakuri では表示できない内容です。Muse アプリで見てください）";
const REASON = {
  not_allowed: "設定の「プラグイン」で、Muse が使ってよい Bot に、Muse と話す Bot を足してください",
  rate_limited: "1 時間に出せる数を超えました。後でまた試します",
};
const seenKey = (chat: string | null) => `seen:${chat ?? "main"}`;
const rawSeenKey = (chat: string | null) => `raw:${chat ?? "main"}`;
const choicesKey = (chat: string | null) => `choices:${chat ?? "main"}`;
const sentKey = (chat: string | null) => `sent:${chat ?? "main"}`;
const mineKey = (chat: string | null) => `mine:${chat ?? "main"}`;
/** Muse アプリで持ち主が書いた発言を出すときの、どこで書いたか */
const APP = "Muse アプリ";
const USER_EMPTY = "（文字のない発言です。Muse アプリで見てください）";
const MAX_SENT = 200;
const hashOf = (text: string) => createHash("sha256").update(text.trim()).digest("hex").slice(0, 16);
const upgradedKey = (chat: string | null) => `upgraded:${chat ?? "main"}`;
/** 見直しの版。対応する型を増やして、もう一度見直したいときに上げる */
const UPGRADE = 9;
/** 0.4.0 が出していた文。今は確認のカードで足りる */
const OLD_NOTE = "ほかの Muse とのやりとりで、確認が要ることがあります。Muse アプリで見てください";
const APPROVALS = "approvals";
/** 確認を出せなかったことの印。チャットの名前と重ならない */
const ASKING = Symbol("asking");

/** まだ答えていない選択肢 */
interface OpenChoice {
  seq: number;
  botId: string;
  messageId: string;
  choices: string[];
  /** 質問の文。引用つきの答えが、どれへのものかを見分ける */
  text?: string;
}
/** 答えを待っている確認 */
type OpenApprovals = Record<string, { botId: string; messageId: string; title: string; /** Muse を開くリンクを付けた */ link?: true }>;

/** 上限で出せなかった */
class Refused extends Error {
  constructor(readonly reason: keyof typeof REASON) {
    super(reason);
  }
}

const RAW_HEAD = "対応していない型：";
const rawText = (o: Pick<OddItem, "type" | "data">) => {
  const json = JSON.stringify(o.data, null, 2);
  return `${RAW_HEAD}\`${o.type}\`\n\n\`\`\`json\n${json.length > MAX_RAW ? `${json.slice(0, MAX_RAW)}\n…（長いため、ここまで）` : json}\n\`\`\``;
};
const RAW_PART = /対応していない型：`([^`\n]+)`\n\n```json\n([\s\S]*?)\n```(?=\n\n対応していない型：|$)/g;

interface Post extends View {
  /** この投稿に入っている最後の通し番号 */
  seq: number;
  id: string;
  raw?: true;
  /** Muse アプリで持ち主が書いた発言 */
  user?: true;
}

export interface SpokenDeps {
  kv: PluginKv;
  logger: Logger;
  /** そのチャットで話している Bot。まだいなければ undefined */
  botId(chat: string | null): string | undefined;
  bots: Pick<PluginBotsFacade, "post" | "update" | "remove" | "react" | "posted">;
  image: FetchImage;
  file: FetchFile;
  /** 出せなかった分を、もう一度橋に尋ねる */
  retry(): void;
  onChange(): void;
  retryMs?: number;
  liveMs?: number;
}

export class Spoken {
  private queue: Promise<void> = Promise.resolve();
  /** 確認は、発言とは別の列で出す。発言は返事が終わるまで待たされ、その返事は確認の答えを待っていることがある */
  private asking: Promise<void> = Promise.resolve();
  private sending: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private liveTimer: ReturnType<typeof setTimeout> | undefined;
  private live: { chat: string | null; text: string }[] = [];
  private liveAt = -Infinity;
  private stopped = false;
  /** 最後に届いた、確認の一覧。見直しで出し直したカードの答えを知るのに使う */
  private snapshot: { full: boolean; items: Approval[] } | undefined;
  private problems = new Map<string | symbol | null, string>();

  constructor(private readonly d: SpokenDeps) {}

  problem(): string | undefined {
    return [...this.problems.values()][0];
  }

  /** 同じ履歴が続けて届いても 2 度出さないよう、1 つずつ処理する */
  async receive(b: SpokenBatch): Promise<void> {
    const asked = (b.live ?? []).flatMap((o) => approvalsIn(o.type, o.data) ?? []);
    for (const a of asked) void this.ask(a);
    this.queue = this.queue
      .then(() => this.take(b, asked.length > 0))
      .catch((e) => this.failed(b.chat, e));
    await this.queue;
    await this.asking;
  }

  /** Muse が受け付けた発言を覚える。リアクションが付いたときに、どの発言かを見分けるのに使う */
  sent(chat: string | null, m: { text: string; botId: string; messageId: string }): Promise<void> {
    return (this.sending = this.sending
      .catch(() => {})
      .then(async () => {
        const old = (await this.d.kv.get<Sent[]>(sentKey(chat))) ?? [];
        await this.d.kv.set(sentKey(chat), [...old, { hash: hashOf(m.text), botId: m.botId, messageId: m.messageId }].slice(-MAX_SENT));
      }));
  }

  /** karakuri から送った発言を覚える。履歴に出てきたときに、出さないものを見分ける。届いた履歴と同じ列で処理する */
  mine(m: Mine): Promise<void> {
    this.queue = this.queue
      .then(async () => {
        const old = (await this.d.kv.get<Omit<Mine, "chat">[]>(mineKey(m.chat))) ?? [];
        await this.d.kv.set(mineKey(m.chat), [...old, { ids: m.ids, streamed: m.streamed }].slice(-MAX_SENT));
      })
      .catch((e) => void this.d.logger.warn("muse message not remembered", { error: String(e) }));
    return this.queue;
  }

  /**
   * 持ち主の発言は、Muse アプリで書いたものだけ出す。その返事も出す。
   * karakuri から送った発言への返事は、覚えている発言のうち、画面に流せなかった分と後から届いた分だけ出す
   */
  private async shown(chat: string | null, items: SpokenItem[]): Promise<SpokenItem[]> {
    if (!items.some((i) => i.user || i.to)) return items;
    const mine = (await this.d.kv.get<Omit<Mine, "chat">[]>(mineKey(chat))) ?? [];
    return items.filter((i) => {
      if (i.user) return !!i.app && !mine.some((m) => m.ids.includes(i.ref ?? i.id));
      if (i.to) return !!i.app || mine.some((m) => m.ids.includes(i.to!) && !m.streamed.includes(i.ref ?? i.id));
      return true;
    });
  }

  /** リアクションを、karakuri の同じ発言に付ける。見つからなければ false */
  private async react(chat: string | null, message: string | null | undefined, users: User[], reactions: string[]): Promise<boolean> {
    const at = message ? users.findIndex((u) => u.id === message) : -1;
    if (at < 0) return false;
    await this.sending.catch(() => {});
    const { text } = users[at]!;
    // 同じ文が何度もあれば、後ろから数えて同じ順番のもの
    const later = users.slice(at + 1).filter((u) => u.text.trim() === text.trim()).length;
    const m = ((await this.d.kv.get<Sent[]>(sentKey(chat))) ?? []).filter((x) => x.hash === hashOf(text)).at(-1 - later);
    return !!m && this.d.bots.react(m.botId, m.messageId, reactions);
  }

  private ask(a: { full: boolean; items: Approval[] }): Promise<void> {
    if (a.full) this.snapshot = a;
    return (this.asking = this.asking
      .then(async () => {
        if (this.stopped) return;
        await this.takeApprovals(a);
        if (this.problems.delete(ASKING)) this.d.onChange();
      })
      .catch((e) => this.failed(ASKING, e)));
  }

  private failed(where: string | symbol | null, e: unknown): void {
    if (e instanceof Refused) this.fail(where, REASON[e.reason], e.reason);
    else this.fail(where, "Bot の発言として出せませんでした", String(e));
  }

  private async take(b: SpokenBatch, asked: boolean): Promise<void> {
    if (this.stopped) return;
    const key = seenKey(b.chat);
    const rawKey = rawSeenKey(b.chat);
    let seen = await this.d.kv.get<number>(key);
    // Muse が履歴を作り直すと、番号が小さい方からやり直しになる（2026-12-26 に実物で起きた）。
    // 見た位置より手前で履歴が終わっていたら、履歴に残っている分を出し直す。
    // 同じ発言は dedupeKey で 2 度出ない。対応していない型は出し直さない
    const renumbered = seen !== undefined && b.last > 0 && b.last < seen;
    if (renumbered) {
      this.d.logger.warn("muse history renumbered", { chat: b.chat, seen, last: b.last });
      seen = 0;
      await this.d.kv.set(key, 0);
      await this.d.kv.set(rawKey, b.last);
    }
    // この番号がない古い版から上げたときは、履歴に残っている分も出す
    const rawSeen = seen === undefined ? b.last : ((await this.d.kv.get<number>(rawKey)) ?? 0);
    const odd = (b.odd ?? []).filter((o) => o.seq > rawSeen);
    const live = b.live ?? [];
    const botId = this.d.botId(b.chat);
    // 控えに失敗しても、発言は出す
    if (await keepOdd(this.d.kv, b.chat, [...odd, ...live]).catch((e) => void this.d.logger.warn("muse unsupported message not recorded", { error: String(e) }))) this.d.onChange();
    // 発言を出せなくても失わないよう、知らないものは先にためる
    const cards: Post[] = [];
    for (const o of live) {
      if (approvalsIn(o.type, o.data)) continue; // receive が別の列に回した
      const reactions = reactionsIn(o.type, o.data);
      if (reactions && (await this.react(b.chat, o.message, b.users ?? [], reactions).catch((e) => void this.d.logger.warn("muse reaction not shown", { error: String(e) })))) continue;
      const view = await show(o.type, o.data, this.d.image, this.d.file);
      if (typeof view === "object" && view.notice) {
        await this.notice(b.chat, { ...view, id: `notice:${o.id}` });
        continue;
      }
      if (view === "quiet" || !botId) continue;
      if (view === "raw") this.live.push({ chat: b.chat, text: rawText(o) });
      else cards.push({ ...view, seq: 0, id: `live:${b.chat ?? "main"}:${o.id}` });
    }
    // 初めて見るチャットと、まだだれも話していないチャットでは、これまでの分を出さない
    if (seen === undefined || !botId) {
      await this.d.kv.set(key, Math.max(seen ?? 0, b.last));
      await this.d.kv.set(rawKey, Math.max(rawSeen, b.last));
    } else {
      if ((await this.upgrade(b, botId)) && this.snapshot && !asked) void this.ask(this.snapshot);
      for (const p of [...cards, ...(await this.toPosts(await this.shown(b.chat, b.items.filter((x) => x.seq > seen!)), odd, b.chat))]) {
        if (this.stopped) return;
        const messageId = await this.post(botId, p);
        if (messageId && p.choices) await this.openChoice(b.chat, { seq: p.seq || b.last, botId, messageId, choices: p.choices, text: p.text });
        if (p.seq > rawSeen) await this.d.kv.set(rawKey, p.seq);
        if (p.seq > seen) await this.d.kv.set(key, p.seq);
      }
      if (b.last > seen) await this.d.kv.set(key, b.last);
      if (b.last > rawSeen) await this.d.kv.set(rawKey, b.last);
      await this.closeChoices(b.chat, b.users ?? []);
    }
    if (this.problems.delete(b.chat)) this.d.onChange();
    await this.flushLive();
  }

  /** どのチャットの受信にも同じものが来るので、1 度だけ出す。出せなくても、発言は止めない */
  private async notice(chat: string | null, v: View & { id: string }): Promise<void> {
    const botId = v.here ? this.d.botId(chat) : (this.d.botId(null) ?? this.d.botId(chat));
    if (!botId) return;
    await this.post(botId, v).catch((e) => this.d.logger.warn("muse notice not shown", { reason: e instanceof Refused ? e.reason : String(e) }));
  }

  /** 出せたら、メッセージの ID を返す。もう出してあれば undefined */
  private async post(botId: string, v: View & { id: string; user?: true }, now = false): Promise<string | undefined> {
    const r: PluginPostResult = v.user
      ? await this.d.bots.post({ botId, sourceName: APP, text: v.text, dedupeKey: v.id, asUser: true })
      : await this.d.bots.post({ botId, sourceName: "Muse", text: v.text, dedupeKey: v.id, ...(v.card ? { card: v.card } : {}), ...(v.notice ? { notice: true as const } : {}), ...(now ? { now: true as const } : {}) });
    if (r.accepted) return r.messageId;
    if (r.reason !== "duplicate") throw new Refused(r.reason);
    return undefined;
  }

  /** 来た順に並べる。続く生のデータは、1 時間に出せる数があるので 1 件にまとめる */
  private async toPosts(items: SpokenItem[], odd: OddItem[], chat: string | null): Promise<Post[]> {
    const posts: Post[] = [];
    const push = (p: Post) => {
      const prev = posts.at(-1);
      if (prev?.raw && p.raw && prev.text.length + p.text.length + 2 <= MAX_POST) Object.assign(prev, { seq: p.seq, id: p.id, text: `${prev.text}\n\n${p.text}` });
      else posts.push(p);
    };
    for (const seq of [...new Set([...items, ...odd].map((x) => x.seq))].sort((x, y) => x - y)) {
      const item = items.find((i) => i.seq === seq);
      const o = odd.find((x) => x.seq === seq);
      const id = `raw:${chat ?? "main"}:${seq}`;
      const view = o ? await show(o.type, o.data, this.d.image, this.d.file) : "quiet";
      const text = item && (item.text.length > MAX_POST ? `${item.text.slice(0, MAX_POST - 40)}\n\n（長いため、続きは Muse アプリで）` : item.text);
      if (item?.user) {
        push({ seq, id: item.id, text: text || USER_EMPTY, user: true });
        continue;
      }
      if (typeof view === "object") {
        if (!text) push({ ...view, seq, id: item?.id ?? id });
        // カードで見えるものは、文字では繰り返さない
        else if (view.card) push({ ...view, text, seq, id: item.id });
        else {
          push({ seq, id: item.id, text });
          push({ ...view, seq, id });
        }
        continue;
      }
      if (item && (text || view === "quiet")) push({ seq, id: item.id, text: text || CANNOT_SHOW });
      if (o && view === "raw") push({ seq, id, raw: true, text: rawText(o) });
    }
    return posts;
  }

  // ── 選択肢 ──────────────────────────────

  private async openChoice(chat: string | null, c: OpenChoice): Promise<void> {
    await this.d.kv.set(choicesKey(chat), [...((await this.d.kv.get<OpenChoice[]>(choicesKey(chat))) ?? []), c].slice(-20));
  }

  /** 後から持ち主が選択肢の文字を言っていたら、その質問だけを終える。ほかのことを言っていたら、すべて終える（Muse アプリで答えたときも） */
  private async closeChoices(chat: string | null, users: User[]): Promise<void> {
    const open = (await this.d.kv.get<OpenChoice[]>(choicesKey(chat))) ?? [];
    let left = open;
    const close = async (c: OpenChoice, answer?: string) => {
      left = left.filter((x) => x !== c);
      await this.d.bots.update({ botId: c.botId, messageId: c.messageId, card: closedChoices(c.choices, answer) });
    };
    for (const u of [...users].sort((x, y) => x.seq - y.seq)) {
      const asked = left.filter((c) => c.seq < u.seq);
      if (!asked.length) continue;
      const { quote, answer } = answerOf(u.text);
      const fits = asked.filter((c) => c.choices.includes(answer));
      const hit = (quote && fits.findLast((c) => c.text && oneLine(c.text).startsWith(quote))) || fits.at(-1);
      if (hit) await close(hit, answer);
      // 引用があるのに合うものがなければ、もう閉じた質問への答え
      else if (!quote) for (const c of asked) await close(c);
    }
    // 同じ履歴がまた届くので、見終えた発言を次に数えない
    const last = Math.max(0, ...users.map((u) => u.seq));
    if (open.some((c) => c.seq < last)) await this.d.kv.set(choicesKey(chat), left.map((c) => ({ ...c, seq: Math.max(c.seq, last) })));
  }

  // ── 確認 ──────────────────────────────

  /** 確認の知らせは、どのチャットの受信にも同じものが来る。確認が起きたチャットの Bot に、1 度だけ出す */
  private async takeApprovals({ full, items }: { full: boolean; items: Approval[] }): Promise<void> {
    const open = (await this.d.kv.get<OpenApprovals>(APPROVALS)) ?? {};
    const settle = async (id: string, a?: Approval) => {
      const o = open[id]!;
      const v = settledView(o.title, a);
      await this.d.bots.update({ botId: o.botId, messageId: o.messageId, text: v.text, card: v.card! });
      delete open[id];
      await this.d.kv.set(APPROVALS, open);
    };
    for (const a of items) {
      if (!a.pending) {
        if (open[a.id]) await settle(a.id, a);
        continue;
      }
      const shown = open[a.id];
      if (shown && !shown.link) {
        // リンクのない版が出したカード
        await this.d.bots.update({ botId: shown.botId, messageId: shown.messageId, card: (await approvalView(a, this.d.image)).card! });
        shown.link = true;
        await this.d.kv.set(APPROVALS, open);
      }
      const botId = this.d.botId(a.scope) ?? this.d.botId(null);
      if (shown || !botId) continue;
      const messageId = await this.post(botId, { ...(await approvalView(a, this.d.image)), id: `approval:${a.id}` }, true);
      if (!messageId) continue;
      open[a.id] = { botId, messageId, title: approvalTitle(a), link: true };
      await this.d.kv.set(APPROVALS, open);
    }
    if (full) for (const id of Object.keys(open)) if (!items.some((a) => a.id === id)) await settle(id);
  }

  // ── 前の版で出したもの ──────────────────────────────

  /** 前の版が出した発言のうち、今は対応しているものを置き換える。会話と見直しの版ごとに 1 度だけ */
  private async upgrade({ chat, users = [], odd = [] }: SpokenBatch, botId: string): Promise<boolean> {
    if ((await this.d.kv.get(upgradedKey(chat))) === UPGRADE) return false;
    const posted: Awaited<ReturnType<PluginBotsFacade["posted"]>>["messages"] = [];
    let before: string | undefined;
    for (let page = 0; page < 50; page++) {
      const r = await this.d.bots.posted(botId, before);
      posted.push(...r.messages);
      if (!r.next) break;
      before = r.next;
    }
    for (const m of posted) {
      const text = m.text.startsWith(RAW_HEAD) ? m.text : withoutMarks(m.text);
      const card = renewChoices(m.card);
      if (!card && text === m.text) continue;
      await this.d.bots.update({ botId, messageId: m.id, ...(text && text !== m.text ? { text } : {}), ...(card ? { card } : {}) });
      m.text = text || m.text;
    }
    // 取り寄せられなかった画像とファイル。場所は会話に残していないので、履歴にあるものだけやり直す
    for (const o of odd) {
      const v = await show(o.type, o.data, this.d.image, this.d.file);
      if (typeof v !== "object" || !v.card?.blocks.some((b) => b.type === "image" || b.type === "file")) continue;
      const m = posted.find((x) => x.text === v.text && !x.card?.blocks.some((b) => b.type === "file"));
      if (m) await this.d.bots.update({ botId, messageId: m.id, card: v.card });
    }
    for (const m of posted) {
      const body = m.text.startsWith(OLD_NOTE) ? m.text.slice(OLD_NOTE.length).trimStart() : m.text;
      if (body === m.text && !body.startsWith(RAW_HEAD)) continue;
      const parts = [...body.matchAll(RAW_PART)];
      if (parts.map((p) => p[0]).join("\n\n") !== body) continue; // 読み切れないものは触らない
      const views: View[] = [];
      for (const [whole, type, json] of parts as unknown as [string, string, string][]) {
        let data: unknown;
        try {
          data = JSON.parse(json);
        } catch {
          // 長くて切れたもの。待っていた確認は読めればカードにし、なかったと分かれば出さない
          const waiting = type === "approvals.snapshot" ? cutApprovals(json) : [];
          if (!waiting.length && !(type === "approvals.snapshot" && json.includes('"pending_approvals": []'))) views.push({ text: whole });
          for (const a of waiting) {
            // どのチャットにも同じものが届いていたので、出す会話のものだけを残す
            const open = (await this.d.kv.get<OpenApprovals>(APPROVALS)) ?? {};
            if (open[a.id] || (this.d.botId(a.scope) ?? this.d.botId(null)) !== botId) continue;
            views.push(await approvalView(a, this.d.image));
            await this.d.kv.set(APPROVALS, { ...open, [a.id]: { botId, messageId: m.id, title: approvalTitle(a) } });
          }
          continue;
        }
        if (approvalsIn(type, data)?.full) continue; // 今の分は、つないだときにまた届く
        const v = await show(type, data, this.d.image, this.d.file);
        if (v === "quiet") continue;
        if (v !== "raw" && v.notice) {
          // メインチャットの Bot の会話にも同じものがある
          if (v.here || (this.d.botId(null) ?? botId) === botId) views.push(v);
          continue;
        }
        if (v === "raw") {
          views.push({ text: whole });
          continue;
        }
        const row = data as { seq?: number; display_text?: string };
        const own = type.startsWith("message+") ? posted.find((x) => x.id !== m.id && x.text === withoutMarks(row.display_text ?? "")) : undefined;
        let { card } = v;
        if (v.choices) {
          const after = users.filter((u) => u.seq > (row.seq ?? 0));
          if (after.length) card = closedChoices(v.choices, answerIn(v.choices, after));
          else await this.openChoice(chat, { seq: row.seq ?? 0, botId, messageId: (own ?? m).id, choices: v.choices });
        }
        // 元の発言が会話にあれば、そちらに付ける
        if (own && card) await this.d.bots.update({ botId, messageId: own.id, card });
        else views.push({ text: v.text, ...(card ? { card } : {}) });
      }
      if (!views.length) {
        await this.d.bots.remove(botId, m.id);
        continue;
      }
      const { text, card, notice } = merge(views);
      if (text !== m.text) await this.d.bots.update({ botId, messageId: m.id, text, card: card ?? null, ...(notice ? { notice } : {}) });
    }
    await this.d.kv.set(upgradedKey(chat), UPGRADE);
    return true;
  }

  // ── 知らないもの ──────────────────────────────

  /** たまった分から、1 件にまとめられるだけ出す。残りは間を空けて出す */
  private async flushLive(): Promise<void> {
    const first = this.live[0];
    if (!first || this.stopped) return;
    const wait = this.liveAt + (this.d.liveMs ?? LIVE_MS) - Date.now();
    if (wait > 0) return this.laterLive(wait);
    const botId = this.d.botId(first.chat);
    const batch: typeof this.live = [];
    let size = 0;
    for (const l of this.live.filter((x) => x.chat === first.chat)) {
      if (batch.length && size + l.text.length + 2 > MAX_POST) break;
      batch.push(l);
      size += l.text.length + 2;
    }
    if (botId) {
      const text = batch.map((l) => l.text).join("\n\n");
      await this.post(botId, { text, id: `live:${createHash("sha256").update(text).digest("hex")}` });
      this.liveAt = Date.now();
    }
    this.live = this.live.filter((l) => !batch.includes(l));
    if (this.live.length) this.laterLive(this.d.liveMs ?? LIVE_MS);
  }

  private laterLive(ms: number): void {
    clearTimeout(this.liveTimer);
    this.liveTimer = setTimeout(() => {
      this.queue = this.queue
        .then(() => this.flushLive())
        .catch((e) => this.fail(this.live[0]?.chat ?? null, e instanceof Refused ? REASON[e.reason] : "Bot の発言として出せませんでした", String(e)));
    }, ms);
    this.liveTimer.unref();
  }

  private fail(chat: string | symbol | null, message: string, reason: string): void {
    if (this.stopped) return;
    this.d.logger.warn("muse message not shown", { reason });
    this.problems.set(chat, message);
    this.d.onChange();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.d.retry(), this.d.retryMs ?? RETRY_MS);
    this.timer.unref();
  }

  async forget(chat: string | null): Promise<void> {
    await this.queue;
    for (const key of [seenKey, rawSeenKey, choicesKey, sentKey, mineKey, upgradedKey]) await this.d.kv.delete(key(chat));
    this.live = this.live.filter((l) => l.chat !== chat);
    this.problems.delete(chat);
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    clearTimeout(this.liveTimer);
  }
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
/** ほかにも選択肢があるとき、karakuri は答えの前に質問を引用する（「> 質問」、空行、答え） */
function answerOf(text: string): { quote?: string; answer: string } {
  const m = /^> ([^\n]+)\n+([^]+)$/.exec(text.trim());
  return m ? { quote: m[1]!.replace(/…$/, "").trim(), answer: m[2]!.trim() } : { answer: text.trim() };
}

/** 選択肢の後の最初の発言が、選択肢のどれかならそれ */
function answerIn(choices: string[], after: { seq: number; text: string }[]): string | undefined {
  const first = [...after].sort((x, y) => x.seq - y.seq)[0]?.text.trim();
  return choices.find((c) => c === first);
}
