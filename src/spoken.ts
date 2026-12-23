// Muse が自分から言ったことを、選んだ Bot の発言として karakuri の会話に出す
import type { Logger, PluginKv, PluginPostInput, PluginPostResult } from "@karakuri/plugin-sdk";

export interface SpokenItem {
  seq: number;
  id: string;
  text: string;
}
/** 橋が履歴から選んだもの。chat が null ならメインチャット */
export interface SpokenBatch {
  chat: string | null;
  items: SpokenItem[];
  /** ここまでは見た、という通し番号 */
  last: number;
}

const RETRY_MS = 10 * 60_000;
const MAX_POST = 32_000;
const QUOTES = 3;
const QUOTE_CHARS = 1_500;
const seenKey = (chat: string | null) => `seen:${chat ?? "main"}`;
const QUOTE_KEY = "unanswered";

export interface SpokenDeps {
  kv: PluginKv;
  logger: Logger;
  /** 出す先の Bot。空なら出さない */
  botId(): string;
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
  problem: string | undefined;

  constructor(private readonly d: SpokenDeps) {}

  /** 同じ履歴が続けて届いても 2 度出さないよう、1 つずつ処理する */
  receive(b: SpokenBatch): Promise<void> {
    return (this.queue = this.queue.then(() => this.take(b)).catch((e) => this.fail("Bot の発言として出せませんでした", String(e))));
  }

  private async take(b: SpokenBatch): Promise<void> {
    const botId = this.d.botId();
    if (!botId || this.stopped) return;
    const key = seenKey(b.chat);
    const seen = await this.d.kv.get<number>(key);
    // 初めて見るチャットでは、これまでの分を出さない
    if (seen === undefined) return this.d.kv.set(key, b.last);
    for (const i of b.items.filter((x) => x.seq > seen).sort((x, y) => x.seq - y.seq)) {
      if (this.stopped) return;
      const text = i.text.length > MAX_POST ? `${i.text.slice(0, MAX_POST - 40)}\n\n（長いため、続きは Muse アプリで）` : i.text;
      const r = await this.d.post({ botId, sourceName: "Muse", text, dedupeKey: i.id });
      if (!r.accepted && r.reason !== "duplicate") {
        return this.fail(r.reason === "not_allowed" ? "設定の「プラグイン」で、Muse が使ってよい Bot に、出す先の Bot を足してください" : "1 時間に出せる数を超えました。後でまた試します", r.reason);
      }
      await this.d.kv.set(key, i.seq);
      if (b.chat === null) {
        const old = (await this.d.kv.get<string[]>(QUOTE_KEY)) ?? [];
        await this.d.kv.set(QUOTE_KEY, [...old, text.slice(0, QUOTE_CHARS)].slice(-QUOTES));
      }
    }
    if (b.last > seen) await this.d.kv.set(key, b.last);
    if (this.problem) {
      this.problem = undefined;
      this.d.onChange();
    }
  }

  private fail(message: string, reason: string): void {
    if (this.stopped) return;
    this.d.logger.warn("muse message not shown", { reason });
    this.problem = message;
    this.d.onChange();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.d.retry(), this.d.retryMs ?? RETRY_MS);
    this.timer.unref();
  }

  /** メインチャットで言ったことへの返事はサイドチャットに届くので、何への返事かが分かるように添える */
  async quote(): Promise<string> {
    const said = (await this.d.kv.get<string[]>(QUOTE_KEY)) ?? [];
    if (!said.length) return "";
    return `（メインチャットで、あなたが次のように言った後の発言です）\n${said.map((t) => t.split("\n").map((l) => `> ${l}`).join("\n")).join("\n>\n")}\n\n`;
  }

  async quoted(): Promise<void> {
    await this.d.kv.delete(QUOTE_KEY);
  }

  /** 出す先を変えたら、これまでの分を出さないように見直す */
  async forget(): Promise<void> {
    await this.queue;
    for (const { key } of await this.d.kv.list("seen:")) await this.d.kv.delete(key);
    await this.quoted();
    this.problem = undefined;
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }
}
