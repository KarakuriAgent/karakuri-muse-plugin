// Muse を karakuri の「モデル」に見せる、OpenAI 互換のサーバー。127.0.0.1 だけで開く。
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Logger } from "@karakuri/plugin-sdk";
import { MuseError, type MuseTransport } from "./connection.js";
import type { OwnerGate, WireMessage } from "./gate.js";

const MAX_BODY = 32 * 1024 * 1024;
/** 橋が受け付ける長さ */
const MAX_TEXT = 32_000;
export const MODEL_ID = "muse";
export const HOLD_SECONDS = 15 * 60;

/** karakuri の会話と、Muse のサイドチャットの対応 */
export interface ChatMap {
  get(sessionId: string): Promise<string | undefined>;
  set(sessionId: string, chat: string): Promise<void>;
}

export interface ServerDeps {
  key: string;
  gate: OwnerGate;
  muse: MuseTransport;
  chats: ChatMap;
  /** true なら、会話を分けずにメインチャットで話す */
  mainChat?(): boolean;
  /** 発言の前に添える文。Muse が受け付けたら used を呼ぶ */
  quote?(sessionId: string): Promise<{ text: string; used(): void } | undefined>;
  logger: Logger;
  /** 返事が途切れないように、コメント行を送る間隔 */
  heartbeatMs?: number;
}

const digest = (s: string) => createHash("sha256").update(s).digest();

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req as AsyncIterable<Buffer>) {
    size += c.length;
    if (size > MAX_BODY) throw new Error("too large");
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function createMuseServer(d: ServerDeps): Server {
  // クライアントは失敗すると自動で送り直すので、断るときはやめさせる
  const refuse = (res: ServerResponse, status: number, message: string) => {
    res.writeHead(status, { "content-type": "application/json", "x-should-retry": "false" });
    res.end(JSON.stringify({ error: { message, type: "invalid_request_error" } }));
  };

  const complete = async (req: IncomingMessage, res: ServerResponse) => {
    let body: { messages?: WireMessage[]; stream?: boolean };
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return refuse(res, 400, "要求を読めません");
    }
    const sessionId = req.headers["x-session-affinity"];
    if (typeof sessionId !== "string" || !sessionId) return refuse(res, 400, "会話の ID が届いていません。モデルの compat に {\"sendSessionAffinityHeaders\": true} を入れてください");
    if (!body.stream || !Array.isArray(body.messages)) return refuse(res, 400, "この使い方には対応していません");

    const ac = new AbortController();
    res.on("close", () => ac.abort());
    const claim = await d.gate.claim(sessionId, body.messages, ac.signal);
    if (ac.signal.aborted) return;
    if (!claim) return refuse(res, 400, "Muse に送るのは、持ち主本人の新しい発言だけです（記憶の更新・要約・予定・ほかの Bot からの依頼は送りません）");

    let chat: string | null | undefined = d.mainChat?.() ? null : claim.first ? undefined : await d.chats.get(sessionId);
    if (chat === undefined) await d.chats.set(sessionId, (chat = randomUUID()));

    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    const id = `chatcmpl-${randomUUID()}`;
    const send = (delta: Record<string, unknown>, finish: string | null = null) =>
      res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: MODEL_ID, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    const beat = setInterval(() => res.write(": wait\n\n"), d.heartbeatMs ?? 15_000);
    res.write(": start\n\n");
    try {
      const quote = await d.quote?.(sessionId);
      const quoted = quote && quote.text.length + claim.text.length <= MAX_TEXT ? quote : undefined;
      const r = await d.muse.chat({
        chat,
        text: (quoted?.text ?? "") + claim.text,
        onAck: () => quoted?.used(),
        holdSeconds: HOLD_SECONDS,
        signal: ac.signal,
        // 返事ではないので、思考の欄に出す
        onWaiting: () => send({ reasoning_content: "Muse につながるのを待っています。つながったら、この発言を送ります。" }),
        onDelta: (text) => send({ content: text }),
      });
      if (r.rewritten) send({ content: `\n\n---\n\n（Muse が書き直した全文）\n\n${r.text}` });
      else if (!r.text) send({ content: "（Muse の返事は空でした）" });
      send({}, "stop");
      res.write("data: [DONE]\n\n");
    } catch (e) {
      const sent = e instanceof MuseError ? e.sent : "unknown";
      const note = { no: "この発言は Muse に送っていません", unknown: "Muse に届いたか分かりません。Muse アプリで確かめてください", yes: "発言は Muse に届いています。続きは Muse アプリで確かめてください" }[sent];
      d.logger.warn("muse chat failed", { sent, error: String((e as Error).message) });
      // 応答を始めた後のエラーは、クライアントが自動で送り直さない
      res.write(`data: ${JSON.stringify({ error: { message: `${(e as Error).message}。${note}` } })}\n\n`);
    } finally {
      clearInterval(beat);
      res.end();
    }
  };

  const expected = digest(`Bearer ${d.key}`);
  return createServer((req, res) => {
    if (!timingSafeEqual(digest(req.headers.authorization ?? ""), expected)) return refuse(res, 401, "API キーが違います");
    const path = req.url?.split("?")[0];
    if (req.method === "GET" && path === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ object: "list", data: [{ id: MODEL_ID, object: "model", owned_by: "muse" }] }));
    }
    if (req.method !== "POST" || path !== "/v1/chat/completions") return refuse(res, 404, "ありません");
    complete(req, res).catch((e) => {
      d.logger.warn("muse request failed", { error: String(e) });
      if (res.headersSent) res.end();
      else refuse(res, 500, "失敗しました");
    });
  });
}
