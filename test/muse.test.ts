import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ServerEvent } from "@karakuri/plugin-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SpokenBatch } from "../src/spoken.js";
import type { MuseChat } from "../src/chats.js";
import { parseConfig } from "../src/config.js";
import { MuseConnection, MuseError, type MuseStatus } from "../src/connection.js";
import { OwnerGate, type WireMessage } from "../src/gate.js";
import { MAX_IMAGE, MAX_IMAGES, toMuseImage, toMuseImages } from "../src/images.js";
import { createMuseServer } from "../src/server.js";
import { runCommand, SleepCommand } from "../src/sleep-command.js";

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const KEY = "k";
let seq = 0;
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const f of cleanup.splice(0)) f();
});

/** karakuri がモデルに渡す形 */
const wire = (text: string, from = "user"): WireMessage => ({ role: "user", content: [{ type: "text", text: `<message from="${from}" at="2026-12-23T18:00:00+09:00（水）">\n${text}\n</message>` }] });
const started = (text: string, o: { session?: string; run?: string; author?: unknown } = {}): ServerEvent =>
  ({
    agentId: "muse",
    event: {
      type: "run.started",
      runId: o.run ?? `run${++seq}`,
      sessionId: o.session ?? "s1",
      userMessage: { id: `msg${++seq}`, sessionId: o.session ?? "s1", role: "user", ...(o.author ? { author: o.author } : {}), parts: [{ type: "text", text }], meta: {}, createdAt: "" },
    },
  }) as unknown as ServerEvent;
const injected = (text: string, run: string): ServerEvent =>
  ({ agentId: "muse", event: { type: "message.injected", runId: run, inboxId: "i", message: { id: `msg${++seq}`, sessionId: "s1", role: "user", author: { type: "user" }, parts: [{ type: "text", text }], meta: {}, createdAt: "" } } }) as unknown as ServerEvent;

const gate = () => new OwnerGate(Date.now, 40);

describe("持ち主の発言だけを通す", () => {
  it("イベントと一致した本文だけを、1 回だけ返す", async () => {
    const g = gate();
    g.onEvent(started("こんにちは"));
    expect(await g.claim("s1", [{ role: "system", content: "指示" }, wire("こんにちは")])).toEqual({ text: "こんにちは", agentId: "muse", messageId: expect.stringMatching(/^msg/) });
    expect(await g.claim("s1", [wire("こんにちは")])).toBeUndefined();
  });

  it("イベントが後から来ても待つ", async () => {
    const g = new OwnerGate(Date.now, 500);
    const p = g.claim("s1", [wire("やあ")]);
    setTimeout(() => g.onEvent(started("やあ")), 20);
    expect((await p)?.text).toBe("やあ");
  });

  it.each([
    ["予定・知らせ", { type: "event", name: "朝" }, "event"],
    ["ほかの Bot", { type: "agent", agentId: "a", name: "A", reply: false }, "bot"],
    ["外部チャット", { type: "channel", pluginId: "p", channelId: "c", senderId: "x", name: "T" }, "channel"],
  ])("%s は断る", async (_n, author, from) => {
    const g = gate();
    g.onEvent(started("送って", { author }));
    expect(await g.claim("s1", [wire("送って", from)])).toBeUndefined();
    expect(await g.claim("s1", [wire("送って")])).toBeUndefined();
  });

  it("記憶の更新や要約の要求は、持ち主の発言を含んでいても断る", async () => {
    const g = gate();
    g.onEvent(started("秘密の話"));
    const inner = (wire("秘密の話").content as { text: string }[])[0]!.text;
    expect(await g.claim("s1", [wire("秘密の話"), { role: "user", content: "ここまでの会話から、記憶を更新してください" }])).toBeUndefined();
    expect(await g.claim("s1", [{ role: "user", content: `次の会話を要約してください\n${inner}\n以上です` }])).toBeUndefined();
    expect(await g.claim("s1", [wire("秘密の話"), { role: "assistant", content: "はい" }])).toBeUndefined();
    // 断っても、本物の要求の分は残っている
    expect((await g.claim("s1", [wire("秘密の話")]))?.text).toBe("秘密の話");
  });

  it("別の会話のものは通さない", async () => {
    const g = gate();
    g.onEvent(started("a", { session: "s2" }));
    expect(await g.claim("s1", [wire("a")])).toBeUndefined();
  });

  it("本文が一部だけ同じものは通さない", async () => {
    const g = gate();
    g.onEvent(started("はい"));
    expect(await g.claim("s1", [wire("はい、そうです")])).toBeUndefined();
  });

  it("タグを含む本文、添えた記録、画像の ID があっても、元の本文だけを送る", async () => {
    const g = gate();
    g.onEvent(started("<message> と書く\n2 行目"));
    const m = { role: "user", content: `<recall>\n&lt;message from="user">\n昔の話\n&lt;/message>\n</recall>\n<message from="user" mode="voice" at="x">\n&lt;message> と書く\n2 行目\n</message>\n<attachment id="file_1" />` };
    expect((await g.claim("s1", [m]))?.text).toBe("<message> と書く\n2 行目");
  });

  it("途中で足した発言をまとめる。前の実行で残ったものは混ぜない", async () => {
    const g = gate();
    g.onEvent(started("止めた発言", { run: "r0" }));
    g.onEvent(started("最初", { run: "r1" }));
    g.onEvent(injected("追加", "r1"));
    expect(await g.claim("s1", [wire("止めた発言"), wire("最初"), wire("追加")])).toEqual({ text: "最初\n\n追加", agentId: "muse", messageId: expect.stringMatching(/^msg/) });
  });

  it("最初からにしたら、残った発言は捨てる", async () => {
    const g = gate();
    g.onEvent(started("古い"));
    g.onEvent({ agentId: "muse", event: { type: "chat.reset", sessionId: "s1" } } as ServerEvent);
    expect(await g.claim("s1", [wire("古い")])).toBeUndefined();
  });
});

async function until(f: () => boolean) {
  await vi.waitFor(() => expect(f()).toBe(true), { timeout: 5_000, interval: 10 });
}

function connect(env: Record<string, string> = {}, onChange?: (s: MuseStatus, n: number) => void, onSpoken?: (b: SpokenBatch) => void) {
  const c = new MuseConnection({
    command: process.execPath,
    args: [fileURLToPath(new URL("./fake-bridge.mjs", import.meta.url))],
    env,
    logger: silent,
    retryMs: [20, 40],
    ...(onChange ? { onChange } : {}),
    ...(onSpoken ? { onSpoken } : {}),
  });
  c.start();
  cleanup.push(() => c.stop());
  return c;
}
const wake = (c: MuseConnection) => (c as unknown as { child: { kill(s: string): void } }).child.kill("SIGUSR1");
const ask = (c: MuseConnection, text: string, signal?: AbortSignal) => c.chat({ chat: "c", text, holdSeconds: 60, ...(signal ? { signal } : {}) });

describe("接続", () => {
  it("往復できる", async () => {
    const c = connect();
    await until(() => c.status().state === "connected");
    expect(await ask(c, "やあ")).toEqual({ text: "はい、「やあ」", rewritten: false });
  });

  it("見張りの結果を、控えも含めて渡す", async () => {
    const onSpoken = vi.fn();
    const c = connect({}, undefined, onSpoken);
    c.watch([null]);
    await until(() => onSpoken.mock.calls.length > 0);
    expect(onSpoken.mock.calls[0]![0]).toMatchObject({ chat: null, last: 9, items: [{ text: "おはよう" }], odd: [{ type: "card" }] });
  });

  it("画像を取り寄せる。読めなければ undefined", async () => {
    const c = connect();
    await until(() => c.status().state === "connected");
    expect(await c.image("workspace/a.png")).toBe("data:image/png;base64,AA==");
    expect(await c.image("workspace/none")).toBeUndefined();
    expect(await c.file("workspace/empty.sh")).toBe("");
    expect(await c.file("workspace/none")).toBeUndefined();
  });

  it("落ちたら、届いたかどうかを添えて失敗し、起動し直す", async () => {
    const c = connect();
    await until(() => c.status().state === "connected");
    await expect(ask(c, "crash")).rejects.toMatchObject({ sent: "unknown" });
    await until(() => c.status().state === "connected");
    await expect(ask(c, "late-crash")).rejects.toMatchObject({ sent: "yes" });
    await until(() => c.status().state === "connected");
    expect((await ask(c, "ok")).text).toContain("ok");
  });

  it("休んでいたら預かり、起きたら送る。待っている間は取り消せる", async () => {
    const c = connect({ ASLEEP: "1" });
    await until(() => c.status().state === "asleep");
    const p = ask(c, "おはよう");
    const ac = new AbortController();
    const q = ask(c, "やめる", ac.signal);
    q.catch(() => {});
    await until(() => c.waiting() === 2);
    ac.abort();
    await expect(q).rejects.toMatchObject({ sent: "no" });
    expect(c.waiting()).toBe(1);
    wake(c);
    expect((await p).text).toContain("おはよう");
    expect(c.waiting()).toBe(0);
  });

  it("待っている間にプラグインが止まったら、送っていないと言う", async () => {
    const c = connect({ ASLEEP: "1" });
    await until(() => c.status().state === "asleep");
    const p = ask(c, "x");
    p.catch(() => {});
    await until(() => c.waiting() === 1);
    c.stop();
    await expect(p).rejects.toMatchObject({ sent: "no" });
  });

  it("uv がなければ、そう言う", async () => {
    const c = new MuseConnection({ command: "/no/such/uv", args: [], env: {}, logger: silent });
    c.start();
    cleanup.push(() => c.stop());
    await until(() => c.status().state === "error");
    expect(c.status().error).toContain("見つかりません");
    await expect(ask(c, "x")).rejects.toBeInstanceOf(MuseError);
  });
});

describe("休んでいるときのコマンド", () => {
  it("待っている発言があるときだけ、休むたびに 1 回動かす", () => {
    const run = vi.fn();
    const s = new SleepCommand(run);
    s.update("asleep", 0);
    s.update("connecting", 1);
    expect(run).toHaveBeenCalledTimes(0);
    s.update("asleep", 1);
    s.update("asleep", 2);
    s.update("connecting", 2);
    s.update("asleep", 3);
    expect(run).toHaveBeenCalledTimes(1);
    s.update("connected", 0);
    s.update("asleep", 0);
    s.update("asleep", 1);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("サーバーの環境変数を渡さずに動かし、長すぎたら止める", async () => {
    const dir = mkdtempSync(join(tmpdir(), "muse-"));
    process.env.MUSE_TEST_SECRET = "x";
    runCommand(`echo "[$MUSE_TEST_SECRET]" > '${dir}/a'; sleep 1; touch '${dir}/b'`, silent, 300);
    delete process.env.MUSE_TEST_SECRET;
    await new Promise((r) => setTimeout(r, 1_500));
    expect(readFileSync(join(dir, "a"), "utf8")).toBe("[]\n");
    expect(existsSync(join(dir, "b"))).toBe(false);
  });
});

async function serve(env: Record<string, string> = {}) {
  const g = gate();
  const c = connect(env);
  const table: MuseChat[] = [{ id: "muse", name: "メイン", chat: null }, { id: "muse-a", name: "仕事", chat: "side-a" }];
  const used: string[][] = [];
  const server = createMuseServer({
    key: KEY, gate: g, muse: c, logger: silent, heartbeatMs: 20,
    chats: { list: () => table, find: (id) => table.find((x) => x.id === id), used: async (id, bot) => void used.push([id, bot]) },
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  cleanup.push(() => (server.closeAllConnections(), server.close()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const post = (messages: WireMessage[], o: { key?: string; session?: string | null; model?: string; signal?: AbortSignal } = {}) =>
    fetch(`${url}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${o.key ?? KEY}`, ...(o.session === null ? {} : { "x-session-affinity": o.session ?? "s1" }) },
      body: JSON.stringify({ model: o.model ?? "muse", stream: true, messages }),
      ...(o.signal ? { signal: o.signal } : {}),
    });
  return { g, c, used, url, post };
}

describe("モデルとしてのサーバー", () => {
  it("返事を順に流し、モデルごとに決まったチャットへ送る", async () => {
    const { g, c, used, post } = await serve();
    await until(() => c.status().state === "connected");
    const spy = vi.spyOn(c, "chat");
    g.onEvent(started("1 通目"));
    const body = await (await post([wire("1 通目")])).text();
    expect(body).toContain('"content":"はい、"');
    expect(body).toContain('"finish_reason":"stop"');
    expect(body.trim().endsWith("data: [DONE]")).toBe(true);
    g.onEvent(started("2 通目"));
    await (await post([wire("2 通目")], { model: "muse-a" })).text();
    expect(spy.mock.calls.map(([r]) => r.chat)).toEqual([null, "side-a"]);
    expect(used).toEqual([["muse", "muse"], ["muse-a", "muse"]]);
  });

  it("知らないモデルは断り、メインチャットに送らない", async () => {
    const { g, c, post } = await serve();
    await until(() => c.status().state === "connected");
    const spy = vi.spyOn(c, "chat");
    g.onEvent(started("やあ"));
    expect((await post([wire("やあ")], { model: "muse-gone" })).status).toBe(400);
    expect(spy).not.toHaveBeenCalled();
  });

  it("モデルの一覧に、足した会話も出す", async () => {
    const { url } = await serve();
    const r = (await (await fetch(`${url}/models`, { headers: { authorization: `Bearer ${KEY}` } })).json()) as { data: { id: string; capabilities: unknown }[] };
    expect(r.data[1]!.capabilities).toEqual({ session_affinity_headers: true, vision: true });
    expect(r.data.map((m) => m.id)).toEqual(["muse", "muse-a"]);
  });

  it("鍵・会話の ID・持ち主の発言のどれかがなければ、送り直させずに断る", async () => {
    const { post } = await serve();
    const rs = [await post([wire("a")], { key: "z" }), await post([wire("a")], { session: null }), await post([wire("a")])];
    expect(rs.map((r) => r.status)).toEqual([401, 400, 400]);
    for (const r of rs) expect(r.headers.get("x-should-retry")).toBe("false");
  });

  it("休んでいる間はつないだまま待ち、起きたら流す", async () => {
    const { g, c, post } = await serve({ ASLEEP: "1" });
    await until(() => c.status().state === "asleep");
    g.onEvent(started("おはよう"));
    const r = await post([wire("おはよう")]);
    expect(r.status).toBe(200);
    await until(() => c.waiting() === 1);
    await new Promise((f) => setTimeout(f, 60));
    wake(c);
    const body = await r.text();
    expect(body).toContain("reasoning_content");
    expect(body).toContain(": wait");
    expect(body).toContain("おはよう");
  });

  it("画面で止めたら、預かった発言は送らない", async () => {
    const { g, c, post } = await serve({ ASLEEP: "1" });
    await until(() => c.status().state === "asleep");
    g.onEvent(started("やめる"));
    const ac = new AbortController();
    // 応答を捨てると、GC のときに接続まで切れて、待っている様子を見られないことがある
    const r = await post([wire("やめる")], { signal: ac.signal });
    await until(() => c.waiting() === 1);
    ac.abort();
    await until(() => c.waiting() === 0);
    await expect(r.text()).rejects.toThrow();
  });

  it("途中で失敗したら、届いたかどうかを添える。書き直しは全文を足す", async () => {
    const { g, c, post } = await serve();
    await until(() => c.status().state === "connected");
    g.onEvent(started("rewrite"));
    expect(await (await post([wire("rewrite")])).text()).toContain("清書");
    g.onEvent(started("crash"));
    expect(await (await post([wire("crash")])).text()).toContain("届いたか分かりません");
  });
});

/** 圧縮の効かない BMP。大きな写真の代わり */
const bmp = (side: number) => {
  const head = Buffer.alloc(54);
  head.write("BM");
  head.writeUInt32LE(54 + side * side * 4, 2);
  head.writeUInt32LE(54, 10);
  head.writeUInt32LE(40, 14);
  head.writeInt32LE(side, 18);
  head.writeInt32LE(side, 22);
  head.writeUInt16LE(1, 26);
  head.writeUInt16LE(32, 28);
  return Buffer.concat([head, randomBytes(side * side * 4)]);
};
const dataUrl = (b: Buffer, type = "image/png") => `data:${type};base64,${b.toString("base64")}`;
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const withImages = (text: string, ...urls: string[]): WireMessage => {
  const m = wire(text);
  return { ...m, content: [{ type: "text", text: `${(m.content as { text: string }[])[0]!.text}${urls.map((_, i) => `\n<attachment id="file_${i}" />`).join("")}` }, ...urls.map((url) => ({ type: "image_url", image_url: { url } }))] };
};

describe("画像を送る", () => {
  it("通した発言の画像だけを取り出す", async () => {
    const g = gate();
    g.onEvent(started("前の"));
    g.onEvent(started("これは？"));
    const r = await g.claim("s1", [withImages("前の", "data:old"), { role: "assistant", content: "はい" }, withImages("これは？", "data:new")]);
    expect(r).toEqual({ text: "これは？", images: ["data:new"], agentId: "muse", messageId: expect.stringMatching(/^msg/) });
  });

  it("受け取れる形ならそのまま、読めなければ undefined", async () => {
    // 申告された型ではなく、中身で決める
    expect(await toMuseImage(dataUrl(PNG, "image/jpeg"))).toEqual({ mimeType: "image/png", data: PNG.toString("base64") });
    expect(await toMuseImage(dataUrl(Buffer.from("<svg/>"), "image/svg+xml"))).toBeUndefined();
    expect(await toMuseImage("https://example.com/a.png")).toBeUndefined();
  });

  it.runIf(process.platform === "darwin")("大きすぎるものや対応していない形式は、縮めて JPEG にする", async () => {
    const r = await toMuseImage(dataUrl(bmp(2400), "image/bmp"));
    expect(r?.mimeType).toBe("image/jpeg");
    expect(Buffer.from(r!.data, "base64").length).toBeLessThanOrEqual(MAX_IMAGE);
  }, 60_000);

  it.runIf(process.platform === "darwin")("何枚でも、全部で 1 枚分の上限に収める。1 枚でも読めなければ undefined", async () => {
    const big = dataUrl(bmp(1200), "image/bmp");
    const r = await toMuseImages([big, big, dataUrl(PNG)]);
    expect(r?.map((x) => x.mimeType)).toEqual(["image/jpeg", "image/jpeg", "image/png"]);
    expect(r!.reduce((n, x) => n + Buffer.from(x.data, "base64").length, 0)).toBeLessThanOrEqual(MAX_IMAGE);
    expect(await toMuseImages([dataUrl(PNG), dataUrl(Buffer.from("x"))])).toBeUndefined();
  }, 60_000);

  it("橋まで届ける。多すぎるときや読めない画像は、文も送らずに断る", async () => {
    const { g, c, post } = await serve();
    await until(() => c.status().state === "connected");
    const spy = vi.spyOn(c, "chat");
    g.onEvent(started("これは？"));
    expect(await (await post([withImages("これは？", dataUrl(PNG))])).text()).toContain(`image/png ${PNG.toString("base64").length}`);
    g.onEvent(started("2 枚"));
    const one = `image/png ${PNG.toString("base64").length}`;
    expect(await (await post([withImages("2 枚", dataUrl(PNG), dataUrl(PNG))])).text()).toContain(`${one},${one}`);
    expect(spy).toHaveBeenCalledTimes(2);
    g.onEvent(started("多い"));
    const many = await post([withImages("多い", ...Array.from({ length: MAX_IMAGES + 1 }, () => dataUrl(PNG)))]);
    expect([many.status, await many.text()]).toEqual([400, expect.stringContaining("10 枚まで")]);
    g.onEvent(started("壊れた"));
    expect((await post([withImages("壊れた", dataUrl(Buffer.from("x")))])).status).toBe(400);
    expect(spy).toHaveBeenCalledTimes(2);
  });
});

it("設定の値を確かめる", () => {
  expect(parseConfig({ port: 18917, uv: "", sleepCommand: " x " })).toEqual({ port: 18917, uv: "", sleepCommand: "x" });
  expect(parseConfig({ port: 80 })).toContain("ポート");
  expect(parseConfig({ port: 18917, uv: "/no/uv" })).toContain("uv");
});
