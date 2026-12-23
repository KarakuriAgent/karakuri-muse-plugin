// Muse から届いたものを、そのチャットで話している Bot の発言として karakuri の会話に出す
import { createHash } from "node:crypto";
import type { Logger, PluginBotsFacade, PluginKv, PluginPostResult } from "@karakuri/plugin-sdk";
import { type Approval, approvalsIn, approvalTitle, approvalView, closedChoices, type FetchImage, merge, settledView, show, type View } from "./cards.js";
import { keepOdd, type OddItem } from "./odd.js";

export interface SpokenItem {
  seq: number;
  id: string;
  /** 空なら、文字がなくて出せないもの */
  text: string;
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
  users?: { seq: number; text: string }[];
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
const upgradedKey = (chat: string | null) => `upgraded:${chat ?? "main"}`;
const APPROVALS = "approvals";

/** まだ答えていない選択肢 */
interface OpenChoice {
  seq: number;
  botId: string;
  messageId: string;
  choices: string[];
}
/** 答えを待っている確認 */
type OpenApprovals = Record<string, { botId: string; messageId: string; title: string }>;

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
}

export interface SpokenDeps {
  kv: PluginKv;
  logger: Logger;
  /** そのチャットで話している Bot。まだいなければ undefined */
  botId(chat: string | null): string | undefined;
  bots: Pick<PluginBotsFacade, "post" | "update" | "remove" | "posted">;
  image: FetchImage;
  /** 出せなかった分を、もう一度橋に尋ねる */
  retry(): void;
  onChange(): void;
  retryMs?: number;
  liveMs?: number;
}

export class Spoken {
  private queue: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private liveTimer: ReturnType<typeof setTimeout> | undefined;
  private live: { chat: string | null; text: string }[] = [];
  private liveAt = -Infinity;
  private stopped = false;
  private problems = new Map<string | null, string>();

  constructor(private readonly d: SpokenDeps) {}

  problem(): string | undefined {
    return [...this.problems.values()][0];
  }

  /** 同じ履歴が続けて届いても 2 度出さないよう、1 つずつ処理する */
  receive(b: SpokenBatch): Promise<void> {
    return (this.queue = this.queue
      .then(() => this.take(b))
      .catch((e) => (e instanceof Refused ? this.fail(b.chat, REASON[e.reason], e.reason) : this.fail(b.chat, "Bot の発言として出せませんでした", String(e)))));
  }

  private async take(b: SpokenBatch): Promise<void> {
    if (this.stopped) return;
    const key = seenKey(b.chat);
    const seen = await this.d.kv.get<number>(key);
    const rawKey = rawSeenKey(b.chat);
    // この番号がない古い版から上げたときは、履歴に残っている分も出す
    const rawSeen = seen === undefined ? b.last : ((await this.d.kv.get<number>(rawKey)) ?? 0);
    const odd = (b.odd ?? []).filter((o) => o.seq > rawSeen);
    const live = b.live ?? [];
    const botId = this.d.botId(b.chat);
    // 控えに失敗しても、発言は出す
    if (await keepOdd(this.d.kv, b.chat, [...odd, ...live]).catch((e) => void this.d.logger.warn("muse unsupported message not recorded", { error: String(e) }))) this.d.onChange();
    // 発言を出せなくても失わないよう、知らないものは先にためる
    const approvals: { full: boolean; items: Approval[] }[] = [];
    const cards: Post[] = [];
    for (const o of live) {
      const found = approvalsIn(o.type, o.data);
      if (found) {
        approvals.push(found);
        continue;
      }
      const view = await show(o.type, o.data, this.d.image);
      if (view === "quiet" || !botId) continue;
      if (view === "raw") this.live.push({ chat: b.chat, text: rawText(o) });
      else cards.push({ ...view, seq: 0, id: `live:${b.chat ?? "main"}:${o.id}` });
    }
    // 初めて見るチャットと、まだだれも話していないチャットでは、これまでの分を出さない
    if (seen === undefined || !botId) {
      await this.d.kv.set(key, Math.max(seen ?? 0, b.last));
      await this.d.kv.set(rawKey, Math.max(rawSeen, b.last));
    } else {
      await this.upgrade(b.chat, botId, b.users ?? []);
      for (const p of [...cards, ...(await this.toPosts(b.items.filter((x) => x.seq > seen), odd, b.chat))]) {
        if (this.stopped) return;
        const messageId = await this.post(botId, p);
        if (messageId && p.choices) await this.openChoice(b.chat, { seq: p.seq || b.last, botId, messageId, choices: p.choices });
        if (p.seq > rawSeen) await this.d.kv.set(rawKey, p.seq);
        if (p.seq > seen) await this.d.kv.set(key, p.seq);
      }
      if (b.last > seen) await this.d.kv.set(key, b.last);
      if (b.last > rawSeen) await this.d.kv.set(rawKey, b.last);
      await this.closeChoices(b.chat, b.users ?? []);
    }
    for (const a of approvals) await this.takeApprovals(a);
    if (this.problems.delete(b.chat)) this.d.onChange();
    await this.flushLive();
  }

  /** 出せたら、メッセージの ID を返す。もう出してあれば undefined */
  private async post(botId: string, v: View & { id: string }): Promise<string | undefined> {
    const r: PluginPostResult = await this.d.bots.post({ botId, sourceName: "Muse", text: v.text, dedupeKey: v.id, ...(v.card ? { card: v.card } : {}) });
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
      const view = o ? await show(o.type, o.data, this.d.image) : "quiet";
      const text = item && (item.text.length > MAX_POST ? `${item.text.slice(0, MAX_POST - 40)}\n\n（長いため、続きは Muse アプリで）` : item.text);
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

  /** 後から持ち主が何か言っていたら、その選択肢は終わり（Muse アプリで答えたときも） */
  private async closeChoices(chat: string | null, users: { seq: number; text: string }[]): Promise<void> {
    const open = (await this.d.kv.get<OpenChoice[]>(choicesKey(chat))) ?? [];
    const left: OpenChoice[] = [];
    for (const c of open) {
      const after = users.filter((u) => u.seq > c.seq);
      if (!after.length) left.push(c);
      else await this.d.bots.update({ botId: c.botId, messageId: c.messageId, card: closedChoices(c.choices, answerIn(c.choices, after)) });
    }
    if (left.length !== open.length) await this.d.kv.set(choicesKey(chat), left);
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
      const botId = this.d.botId(a.scope) ?? this.d.botId(null);
      if (open[a.id] || !botId) continue;
      const messageId = await this.post(botId, { ...(await approvalView(a, this.d.image)), id: `approval:${a.id}` });
      if (!messageId) continue;
      open[a.id] = { botId, messageId, title: approvalTitle(a) };
      await this.d.kv.set(APPROVALS, open);
    }
    if (full) for (const id of Object.keys(open)) if (!items.some((a) => a.id === id)) await settle(id);
  }

  // ── 前の版で出したもの ──────────────────────────────

  /** 前の版が生のまま出した発言のうち、今は対応しているものを置き換える。会話ごとに 1 度だけ */
  private async upgrade(chat: string | null, botId: string, users: { seq: number; text: string }[]): Promise<void> {
    if (await this.d.kv.get(upgradedKey(chat))) return;
    const posted: { id: string; text: string }[] = [];
    let before: string | undefined;
    for (let page = 0; page < 50; page++) {
      const r = await this.d.bots.posted(botId, before);
      posted.push(...r.messages);
      if (!r.next) break;
      before = r.next;
    }
    for (const m of posted.filter((x) => x.text.startsWith(RAW_HEAD))) {
      const parts = [...m.text.matchAll(RAW_PART)];
      if (parts.map((p) => p[0]).join("\n\n") !== m.text) continue; // 読み切れないものは触らない
      const views: View[] = [];
      for (const [whole, type, json] of parts as unknown as [string, string, string][]) {
        let data: unknown;
        try {
          data = JSON.parse(json);
        } catch {
          // 長くて切れたもの。待っている確認がなかったと分かれば、出さなくてよい
          if (!(type === "approvals.snapshot" && json.includes('"pending_approvals": []'))) views.push({ text: whole });
          continue;
        }
        if (approvalsIn(type, data)?.full) continue; // 今の分は、つないだときにまた届く
        const v = await show(type, data, this.d.image);
        if (v === "quiet") continue;
        if (v === "raw") {
          views.push({ text: whole });
          continue;
        }
        const row = data as { seq?: number; display_text?: string };
        const own = type.startsWith("message+") ? posted.find((x) => x.id !== m.id && x.text === row.display_text?.trim()) : undefined;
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
      const { text, card } = merge(views);
      if (text !== m.text) await this.d.bots.update({ botId, messageId: m.id, text, card: card ?? null });
    }
    await this.d.kv.set(upgradedKey(chat), true);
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

  private fail(chat: string | null, message: string, reason: string): void {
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
    for (const key of [seenKey, rawSeenKey, choicesKey, upgradedKey]) await this.d.kv.delete(key(chat));
    this.live = this.live.filter((l) => l.chat !== chat);
    this.problems.delete(chat);
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    clearTimeout(this.liveTimer);
  }
}

/** 選択肢の後の最初の発言が、選択肢のどれかならそれ */
function answerIn(choices: string[], after: { seq: number; text: string }[]): string | undefined {
  const first = [...after].sort((x, y) => x.seq - y.seq)[0]?.text.trim();
  return choices.find((c) => c === first);
}
