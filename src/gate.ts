// モデルへの要求が、持ち主本人の発言への返信かを確かめる。
// karakuri は同じモデルを、記憶の更新・要約・予定やほかの Bot への返信にも使う。Muse には SDK で送った文が
// すべて「持ち主の発言」として渡るので、karakuri が出したイベントと突き合わせ、一致した本文だけを通す。
import type { ServerEvent } from "@karakuri/plugin-sdk";

const WAIT_MS = 3_000;
const KEEP_MS = 60 * 60_000;
const KEEP_MAX = 200;

/** モデルへの要求の 1 件（OpenAI 互換の messages） */
export interface WireMessage {
  role?: unknown;
  content?: unknown;
}

interface Utterance {
  agentId: string;
  sessionId: string;
  runId: string;
  messageId: string;
  text: string;
  at: number;
}

export interface Claim {
  text: string;
  /** 通した発言に付いていた画像の URL（data:） */
  images?: string[];
  /** 話している Bot */
  agentId: string;
  /** karakuri の発言の ID。まとめたときは最後のもの */
  messageId: string;
}

/** karakuri がユーザーの発言をモデルに渡す形（core の message-format.ts）。前に記録、後ろに画像の ID が付くことがある */
const OWNER_RE = /(?:^|\n)<message from="user"(?: [^>\n]*)?>\n([\s\S]*)\n<\/message>(?:\n<attachment id="[^"\n]*" \/>)*$/;
/** 本文の中のタグは karakuri が無害化しているので、そろえて比べる */
const same = (a: string, b: string) => a.replaceAll("&lt;", "<") === b.replaceAll("&lt;", "<");

function ownerBody(m: WireMessage): string | undefined {
  const text =
    typeof m.content === "string"
      ? m.content
      : Array.isArray(m.content)
        ? m.content.map((p: { type?: string; text?: string }) => (p?.type === "text" ? (p.text ?? "") : "")).join("")
        : "";
  return OWNER_RE.exec(text)?.[1];
}

const imagesOf = (m: WireMessage): string[] =>
  Array.isArray(m.content) ? m.content.flatMap((p: { type?: string; image_url?: { url?: unknown } }) => (p?.type === "image_url" ? [String(p.image_url?.url ?? "")] : [])) : [];

export class OwnerGate {
  /** まだ Muse に送っていない、持ち主の発言（古い順） */
  private waiting: Utterance[] = [];
  private listeners = new Set<() => void>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly waitMs = WAIT_MS,
  ) {}

  onEvent({ event, agentId }: ServerEvent): void {
    if (event.type === "chat.reset") {
      this.waiting = this.waiting.filter((u) => u.sessionId !== event.sessionId);
      return;
    }
    const m = event.type === "run.started" ? event.userMessage : event.type === "message.injected" ? event.message : undefined;
    if (!m || (m.author && m.author.type !== "user")) return;
    const text = m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");
    if (!text.trim()) return;
    const runId = (event as { runId: string }).runId;
    this.waiting = [...this.waiting.filter((u) => this.now() - u.at < KEEP_MS), { agentId: agentId ?? "", sessionId: m.sessionId, runId, messageId: m.id, text, at: this.now() }].slice(-KEEP_MAX);
    for (const f of [...this.listeners]) f();
  }

  /** 一致した発言を取り出す。取り出したものは二度と返さない。イベントが遅れることがあるので少し待つ */
  async claim(sessionId: string, messages: WireMessage[], signal?: AbortSignal): Promise<Claim | undefined> {
    const until = Date.now() + this.waitMs;
    for (;;) {
      if (signal?.aborted) return undefined;
      const hit = this.match(sessionId, messages);
      if (hit) return hit;
      const left = until - Date.now();
      if (left <= 0 || !messages.length || ownerBody(messages.at(-1)!) === undefined) return undefined;
      await this.changed(left, signal);
    }
  }

  private match(sessionId: string, messages: WireMessage[]): Claim | undefined {
    const hits: Utterance[] = [];
    const images: string[] = [];
    // 返信の途中に足した発言は、続けて並ぶことがある。最後のものが一致し、同じ実行のものだけをまとめる
    for (let i = messages.length - 1; i >= 0 && messages[i]!.role === "user"; i--) {
      const body = ownerBody(messages[i]!);
      const u = body === undefined ? undefined : this.waiting.findLast((w) => w.sessionId === sessionId && !hits.includes(w) && (!hits.length || w.runId === hits[0]!.runId) && same(w.text, body));
      if (!u) break;
      hits.unshift(u);
      images.unshift(...imagesOf(messages[i]!));
    }
    if (!hits.length) return undefined;
    this.waiting = this.waiting.filter((w) => !hits.includes(w));
    return { text: hits.map((h) => h.text).join("\n\n"), ...(images.length ? { images } : {}), agentId: hits[0]!.agentId, messageId: hits.at(-1)!.messageId };
  }

  private changed(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.listeners.delete(done);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.listeners.add(done);
      signal?.addEventListener("abort", done);
    });
  }
}
