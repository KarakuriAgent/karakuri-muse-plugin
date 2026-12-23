// Muse が自分から言ったことを、そのチャットで話している Bot の発言として karakuri の会話に出す
import { createHash } from "node:crypto";
import { keepOdd, type OddItem } from "./odd.js";
import type { Logger, PluginKv, PluginPostInput, PluginPostResult } from "@karakuri/plugin-sdk";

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
  /** 対応していない型のもの */
  odd?: OddItem[];
  /** 履歴に残らず、受信にだけ流れた知らないもの */
  live?: OddItem[];
}

const RETRY_MS = 10 * 60_000;
const MAX_POST = 32_000;
/** 受信にだけ流れたものを出す間隔。続けて来ても、1 時間に出せる数を使い切って発言を止めないようにする */
const LIVE_MS = 2 * 60_000;
const CANNOT_SHOW = "（karakuri では表示できない内容です。Muse アプリで見てください）";
const REASON = {
  not_allowed: "設定の「プラグイン」で、Muse が使ってよい Bot に、Muse と話す Bot を足してください",
  rate_limited: "1 時間に出せる数を超えました。後でまた試します",
};
const seenKey = (chat: string | null) => `seen:${chat ?? "main"}`;
const rawSeenKey = (chat: string | null) => `raw:${chat ?? "main"}`;

interface Post {
  /** この投稿に入っている最後の通し番号 */
  seq: number;
  id: string;
  text: string;
}

const rawText = (o: OddItem) => `対応していない型：\`${o.type}\`\n\n\`\`\`json\n${o.raw}\n\`\`\``;

/** 発言と、対応していない型の生のデータを、来た順に並べる。1 時間に出せる数があるので、続く生のデータは 1 件にまとめる */
function toPosts(items: SpokenItem[], odd: OddItem[], chat: string | null): Post[] {
  const raws = new Map(odd.flatMap((o) => (o.raw ? [[o.seq, rawText(o)] as const] : [])));
  const all: (Post & { raw: boolean })[] = items.map((i) => ({
    seq: i.seq,
    id: i.id,
    raw: false,
    text: i.text.length > MAX_POST ? `${i.text.slice(0, MAX_POST - 40)}\n\n（長いため、続きは Muse アプリで）` : i.text || (raws.has(i.seq) ? "" : CANNOT_SHOW),
  }));
  for (const [seq, text] of raws) all.push({ seq, id: `raw:${chat ?? "main"}:${seq}`, raw: true, text });
  const posts: typeof all = [];
  // 同じ番号なら、文字を先に出す
  for (const p of all.filter((x) => x.text).sort((x, y) => x.seq - y.seq || Number(x.raw) - Number(y.raw))) {
    const prev = posts.at(-1);
    if (prev?.raw && p.raw && prev.text.length + p.text.length + 2 <= MAX_POST) Object.assign(prev, { seq: p.seq, id: p.id, text: `${prev.text}\n\n${p.text}` });
    else posts.push(p);
  }
  return posts;
}

export interface SpokenDeps {
  kv: PluginKv;
  logger: Logger;
  /** そのチャットで話している Bot。まだいなければ undefined */
  botId(chat: string | null): string | undefined;
  post(input: PluginPostInput): Promise<PluginPostResult>;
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
    return (this.queue = this.queue.then(() => this.take(b)).catch((e) => this.fail(b.chat, "Bot の発言として出せませんでした", String(e))));
  }

  private async take(b: SpokenBatch): Promise<void> {
    if (this.stopped) return;
    const key = seenKey(b.chat);
    const seen = await this.d.kv.get<number>(key);
    const rawKey = rawSeenKey(b.chat);
    // 生で出すようになる前の版から上げたときは、履歴に残っている分も出す
    const rawSeen = seen === undefined ? b.last : ((await this.d.kv.get<number>(rawKey)) ?? 0);
    const odd = (b.odd ?? []).filter((o) => o.seq > rawSeen);
    const live = b.live ?? [];
    // 発言を出せなくても失わないよう、先にためる
    if (this.d.botId(b.chat)) this.live.push(...live.filter((o) => o.raw).map((o) => ({ chat: b.chat, text: rawText(o) })));
    // 控えに失敗しても、発言は出す
    if (await keepOdd(this.d.kv, b.chat, [...odd, ...live]).catch((e) => void this.d.logger.warn("muse unsupported message not recorded", { error: String(e) }))) this.d.onChange();
    const botId = this.d.botId(b.chat);
    // 初めて見るチャットと、まだだれも話していないチャットでは、これまでの分を出さない
    if (seen === undefined || !botId) {
      await this.d.kv.set(key, Math.max(seen ?? 0, b.last));
      await this.d.kv.set(rawKey, Math.max(rawSeen, b.last));
      return this.flushLive();
    }
    for (const p of toPosts(b.items.filter((x) => x.seq > seen), odd, b.chat)) {
      if (this.stopped) return;
      const r = await this.d.post({ botId, sourceName: "Muse", text: p.text, dedupeKey: p.id });
      if (!r.accepted && r.reason !== "duplicate") return this.fail(b.chat, REASON[r.reason], r.reason);
      await this.d.kv.set(rawKey, Math.max(rawSeen, p.seq));
      if (p.seq > seen) await this.d.kv.set(key, p.seq);
    }
    if (b.last > seen) await this.d.kv.set(key, b.last);
    if (b.last > rawSeen) await this.d.kv.set(rawKey, b.last);
    if (this.problems.delete(b.chat)) this.d.onChange();
    await this.flushLive();
  }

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
      const r = await this.d.post({ botId, sourceName: "Muse", text, dedupeKey: `live:${createHash("sha256").update(text).digest("hex")}` });
      if (!r.accepted && r.reason !== "duplicate") return this.fail(first.chat, REASON[r.reason], r.reason);
      this.liveAt = Date.now();
    }
    this.live = this.live.filter((l) => !batch.includes(l));
    if (this.live.length) this.laterLive(this.d.liveMs ?? LIVE_MS);
  }

  private laterLive(ms: number): void {
    clearTimeout(this.liveTimer);
    this.liveTimer = setTimeout(() => {
      this.queue = this.queue.then(() => this.flushLive()).catch((e) => this.fail(this.live[0]?.chat ?? null, "Bot の発言として出せませんでした", String(e)));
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
    await this.d.kv.delete(seenKey(chat));
    await this.d.kv.delete(rawSeenKey(chat));
    this.live = this.live.filter((l) => l.chat !== chat);
    this.problems.delete(chat);
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    clearTimeout(this.liveTimer);
  }
}
