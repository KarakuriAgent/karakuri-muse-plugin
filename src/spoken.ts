// Muse が自分から言ったことを、選んだ Bot の発言として karakuri の会話に出す
import { createHash } from "node:crypto";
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
const MAX_DELIVER = 8_000;
const REASON = {
  not_allowed: "設定の「プラグイン」で、Muse が使ってよい Bot に、出す先の Bot を足してください",
  rate_limited: "1 時間に出せる数を超えました。後でまた試します",
};
const seenKey = (chat: string | null) => `seen:${chat ?? "main"}`;
const QUOTE_KEY = "unanswered";

export interface SpokenDeps {
  kv: PluginKv;
  logger: Logger;
  /** karakuri からもメインチャットで話すか。それなら、メインチャットの発言は添えなくても通じる */
  mainChat?(): boolean;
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

  /** Muse が呼ぶコマンド karakuri.deliver。Muse ネットワークで届いた文と、Muse が返した文を出す */
  deliver(p: Record<string, unknown>): Promise<{ ok: true; payload: { shown: true } } | { ok: false; error: string }> {
    const str = (k: string, max: number) => (typeof p[k] === "string" ? (p[k] as string).trim().slice(0, max) : "");
    const contact = str("contact", 100).replace(/\s+/g, " ");
    const text = str("text", MAX_DELIVER);
    const reply = str("reply", MAX_DELIVER);
    const run = this.queue.then(async () => {
      if (!contact) return { ok: false as const, error: "contact is required" };
      if (!text && !reply) return { ok: false as const, error: "text or reply is required" };
      const failed = { ok: false as const, error: "karakuri could not show it; tell the owner in the main chat instead" };
      const botId = this.d.botId();
      if (!botId || this.stopped) return failed;
      const quote = (t: string) => t.split(/\r\n|[\n\r]/).map((l) => `> ${l}`).join("\n");
      const body = [
        ...(text ? [`Muse ネットワークで「${contact}」から届きました。\n\n${quote(text)}`] : []),
        ...(reply ? [`Muse が「${contact}」に返しました。\n\n${quote(reply)}`] : []),
      ].join("\n\n");
      // 呼び直しで 2 度出さない。同じ文でも、時間が空けば別のものとして出す
      const hour = Math.floor(Date.now() / 3_600_000);
      const dedupeKey = `deliver:${createHash("sha256").update(JSON.stringify([hour, contact, text, reply])).digest("hex").slice(0, 32)}`;
      const r = await this.d.post({ botId, sourceName: "Muse ネットワーク", text: body, dedupeKey });
      if (!r.accepted && r.reason !== "duplicate") {
        this.fail(REASON[r.reason], r.reason);
        return failed;
      }
      if (r.accepted) await this.remember(body);
      return { ok: true as const, payload: { shown: true as const } };
    });
    this.queue = run.then(
      () => {},
      (e) => this.fail("Bot の発言として出せませんでした", String(e)),
    );
    return run;
  }

  private async remember(text: string): Promise<void> {
    const old = (await this.d.kv.get<string[]>(QUOTE_KEY)) ?? [];
    await this.d.kv.set(QUOTE_KEY, [...old, text.slice(0, QUOTE_CHARS)].slice(-QUOTES));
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
        return this.fail(REASON[r.reason], r.reason);
      }
      await this.d.kv.set(key, i.seq);
      if (b.chat === null && !this.d.mainChat?.()) await this.remember(text);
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

  /** ほかのチャットで言ったことや届いたものへの返事はサイドチャットに届くので、何への返事かが分かるように添える */
  async quote(): Promise<string> {
    const said = (await this.d.kv.get<string[]>(QUOTE_KEY)) ?? [];
    if (!said.length) return "";
    return `（karakuri の画面で、次のあなたの発言やお知らせを見た後の発言です）\n${said.map((t) => t.split("\n").map((l) => `> ${l}`).join("\n")).join("\n>\n")}\n\n`;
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
