// Muse を karakuri の「モデル」に見せる、OpenAI 互換のサーバー。127.0.0.1 だけで開く。
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Logger } from "@karakuri/plugin-sdk";
import type { MuseChat } from "./chats.js";
import { MuseError, type MuseTransport } from "./connection.js";
import type { Claim, OwnerGate, WireMessage } from "./gate.js";
import { MAX_IMAGES, toMuseImages } from "./images.js";

/** 要求には、会話に残っている前の画像も縮めずに入ってくる */
const MAX_BODY = 256 * 1024 * 1024;
export const HOLD_SECONDS = 15 * 60;

export interface ChatTable {
  list(): readonly MuseChat[];
  find(model: unknown): MuseChat | undefined;
  /** その Bot が話した（Muse が受け付けた後に呼ぶ） */
  used(id: string, botId: string): Promise<void>;
  /** その Bot が返事を待ち始めた。戻り値を、終わったら呼ぶ */
  talking?(botId: string): () => void;
}

export interface ServerDeps {
  key: string;
  gate: OwnerGate;
  /** Muse が受け付けた発言 */
  sent?(chat: string | null, claim: Claim): Promise<void>;
  muse: MuseTransport;
  chats: ChatTable;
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
    let body: { model?: unknown; messages?: WireMessage[]; stream?: boolean };
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return refuse(res, 400, "要求を読めません");
    }
    const sessionId = req.headers["x-session-affinity"];
    if (typeof sessionId !== "string" || !sessionId) return refuse(res, 400, "会話の ID が届いていません。モデルの compat に {\"sendSessionAffinityHeaders\": true} を入れてください");
    if (!body.stream || !Array.isArray(body.messages)) return refuse(res, 400, "この使い方には対応していません");

    const target = d.chats.find(body.model);
    if (!target) return refuse(res, 400, "このモデルにつながる Muse の会話がありません。設定の「Muse」で確かめてください");

    const ac = new AbortController();
    res.on("close", () => ac.abort());
    const claim = await d.gate.claim(sessionId, body.messages, ac.signal);
    if (ac.signal.aborted) return;
    if (!claim) return refuse(res, 400, "Muse に送るのは、持ち主本人の新しい発言だけです（記憶の更新・要約・予定・ほかの Bot からの依頼は送りません）");

    // 文だけを送ると、画像も届いたように見えるので、送れなければ発言ごと断る
    const urls = claim.images ?? [];
    if (urls.length > MAX_IMAGES) return refuse(res, 400, `Muse に送れる画像は、1 回に ${MAX_IMAGES} 枚までです。この発言は Muse に送っていません`);
    const images = await toMuseImages(urls);
    if (ac.signal.aborted) return;
    if (!images) return refuse(res, 400, "画像を Muse が受け取れる形にできませんでした。この発言は Muse に送っていません");

    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    const id = `chatcmpl-${randomUUID()}`;
    const send = (delta: Record<string, unknown>, finish: string | null = null) =>
      res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: target.id, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    const beat = setInterval(() => res.write(": wait\n\n"), d.heartbeatMs ?? 15_000);
    res.write(": start\n\n");
    const finished = d.chats.talking?.(claim.agentId);
    try {
      const r = await d.muse.chat({
        chat: target.chat,
        text: claim.text,
        ...(images.length ? { images } : {}),
        onAck: () => {
          void d.chats.used(target.id, claim.agentId).catch((e) => d.logger.warn("muse chat not saved", { error: String(e) }));
          void d.sent?.(target.chat, claim).catch((e) => d.logger.warn("muse message not remembered", { error: String(e) }));
        },
        holdSeconds: HOLD_SECONDS,
        signal: ac.signal,
        // 返事ではないので、思考の欄に出す
        onWaiting: () => send({ reasoning_content: "Muse につながるのを待っています。つながったら、この発言を送ります。" }),
        onDelta: (text) => send({ content: text }),
      });
      if (r.rewritten) send({ content: `\n\n---\n\n（Muse が書き直した全文）\n\n${r.text}` });
      else if (!r.text) send({ content: "（文字のない返事でした。続けて、カードか届いたデータを出します）" });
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
      finished?.();
      res.end();
    }
  };

  const expected = digest(`Bearer ${d.key}`);
  return createServer((req, res) => {
    if (!timingSafeEqual(digest(req.headers.authorization ?? ""), expected)) return refuse(res, 401, "API キーが違います");
    const path = req.url?.split("?")[0];
    if (req.method === "GET" && path === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ object: "list", data: d.chats.list().map((c) => ({ id: c.id, name: c.name, object: "model", owned_by: "muse", context_length: 200_000, capabilities: { session_affinity_headers: true, vision: true } })) }));
    }
    if (req.method !== "POST" || path !== "/v1/chat/completions") return refuse(res, 404, "ありません");
    complete(req, res).catch((e) => {
      d.logger.warn("muse request failed", { error: String(e) });
      if (res.headersSent) res.end();
      else refuse(res, 500, "失敗しました");
    });
  });
}
