// Muse が自分から言ったことを、そのチャットで話している Bot の発言として karakuri の会話に出す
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
}

const RETRY_MS = 10 * 60_000;
const MAX_POST = 32_000;
const CANNOT_SHOW = "（karakuri では表示できない内容です。Muse アプリで見てください）";
const REASON = {
  not_allowed: "設定の「プラグイン」で、Muse が使ってよい Bot に、Muse と話す Bot を足してください",
  rate_limited: "1 時間に出せる数を超えました。後でまた試します",
};
const seenKey = (chat: string | null) => `seen:${chat ?? "main"}`;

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
}

export class Spoken {
  private queue: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | undefined;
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
    // 控えに失敗しても、発言は出す
    if (seen !== undefined && b.odd && (await keepOdd(this.d.kv, b.chat, b.odd.filter((o) => o.seq > seen)).catch((e) => void this.d.logger.warn("muse unsupported message not recorded", { error: String(e) })))) this.d.onChange();
    const botId = this.d.botId(b.chat);
    // 初めて見るチャットと、まだだれも話していないチャットでは、これまでの分を出さない
    if (seen === undefined || !botId) return this.d.kv.set(key, Math.max(seen ?? 0, b.last));
    for (const i of b.items.filter((x) => x.seq > seen).sort((x, y) => x.seq - y.seq)) {
      if (this.stopped) return;
      const text = i.text.length > MAX_POST ? `${i.text.slice(0, MAX_POST - 40)}\n\n（長いため、続きは Muse アプリで）` : i.text || CANNOT_SHOW;
      const r = await this.d.post({ botId, sourceName: "Muse", text, dedupeKey: i.id });
      if (!r.accepted && r.reason !== "duplicate") return this.fail(b.chat, REASON[r.reason], r.reason);
      await this.d.kv.set(key, i.seq);
    }
    if (b.last > seen) await this.d.kv.set(key, b.last);
    if (this.problems.delete(b.chat)) this.d.onChange();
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
    this.problems.delete(chat);
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }
}
