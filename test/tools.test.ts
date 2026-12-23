import { fileURLToPath } from "node:url";
import type { PluginToolOutcome, PluginToolsFacade, PluginToolSummary } from "@karakuri/plugin-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MuseConnection } from "../src/connection.js";
import { ToolPage } from "../src/tool-page.js";
import { blocked, commandName, type Commands, MuseTools, RESULT, toArgs, toCommands, toSpec } from "../src/tools.js";

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).forEach((f) => f()));

const tool = (name: string, o: Partial<PluginToolSummary> = {}): PluginToolSummary => ({ name, provider: "Web", description: `${name} の説明`, inputSchema: { type: "object", properties: { q: { type: "string", description: "言葉" } }, required: ["q"] }, ...o });

describe("コマンドの形", () => {
  it("必須と任意に分け、型と説明だけにする", () => {
    const spec = toSpec(tool("web_search", { inputSchema: { type: "object", required: ["q", "tags"], properties: { q: { type: "string", description: "言葉" }, tags: { type: "array", items: { type: "string" } }, n: { type: ["integer", "null"] }, mode: { enum: ["a", "b"] }, x: {} } } }));
    expect(spec).toMatchObject({
      description: "web_search の説明",
      required: { q: { type: "string", description: "言葉" }, tags: { type: "array", description: 'Schema: {"items":{"type":"string"}}' } },
      optional: { n: { type: "integer" }, mode: { type: "string", description: 'Schema: {"enum":["a","b"]}' } },
    });
    expect(Object.keys((spec as any).optional)).not.toContain("x");
  });

  it("直せないものは理由を返す", () => {
    expect(toSpec(tool("a", { inputSchema: { properties: { q: {} }, required: ["q"] } }))).toContain("「q」");
    expect(toSpec(tool("a", { inputSchema: { properties: { q: { $ref: "#/x" } } } }))).toContain("複雑");
  });

  it("同じ定義の中の参照は展開し、自分を指すものは断る", () => {
    const refs = (defs: object) => toSpec(tool("a", { inputSchema: { type: "object", $defs: defs, required: ["f"], properties: { f: { $ref: "#/$defs/F", description: "絞り込み" }, l: { type: "array", items: { $ref: "#/$defs/F" } } } } }));
    expect(refs({ F: { type: "object", description: "元", properties: { n: { type: "integer" } } } })).toMatchObject({
      required: { f: { type: "object", description: '絞り込み\nSchema: {"properties":{"n":{"type":"integer"}}}' } },
      optional: { l: { type: "array", description: expect.stringContaining('"n":{"type":"integer"}') } },
    });
    expect(refs({ F: { type: "object", properties: { child: { $ref: "#/$defs/F" } } } })).toContain("複雑");
    expect(refs({})).toContain("複雑");
  });

  it("名前を SDK の形にそろえ、重なるものは選べない", () => {
    expect(commandName("svc__Get-Item")).toBe("karakuri.svc__get_item");
    expect(commandName("1st")).toBe("karakuri.t_1st");
    const long = [commandName(`${"x".repeat(80)}1`), commandName(`${"x".repeat(80)}2`)];
    expect(new Set(long).size).toBe(2);
    for (const n of long) expect(n).toMatch(/^karakuri\.[a-z][a-z0-9_]{0,54}$/);
    const list = [tool("a-b"), tool("a_b"), tool("result"), tool("c"), tool("d", { unavailable: "Bot ごと" })];
    expect(list.map((t) => !!blocked(t, list))).toEqual([true, true, true, false, true]);
    expect(Object.keys(toCommands(list, new Set(["a-b", "c", "d"])))).toEqual(["karakuri.c", RESULT]);
    expect(toCommands(list, new Set())).toEqual({});
  });

  it("文字で届いた数や配列だけを直す", () => {
    const spec = { description: "", timeout_ms: 1, required: { n: { type: "integer" as const, description: "" }, l: { type: "array" as const, description: "" } }, optional: { s: { type: "string" as const, description: "" }, b: { type: "boolean" as const, description: "" } } };
    expect(toArgs({ n: "3", l: "[1]", s: "5", b: "yes", other: "1" }, spec)).toEqual({ n: 3, l: [1], s: "5", b: "yes", other: "1" });
  });
});

function setup(list: PluginToolSummary[], o: { limit?: number; kv?: Map<string, unknown>; outcome?: PluginToolOutcome } = {}) {
  const kv = o.kv ?? new Map<string, unknown>();
  const registered: Commands[] = [];
  const called: any[] = [];
  let talking: string[] = [];
  const facade: PluginToolsFacade = {
    list: async () => list,
    call: async (i) => (called.push(i), o.outcome ?? { status: "done", content: [{ type: "text", text: "結果" }] }),
    result: async (id) => {
      if (id !== "ptc_1") throw Object.assign(new Error("no"), { code: "not_found" });
      return { status: "refused", reason: "拒否されました" };
    },
  };
  const tools = new MuseTools({
    kv: { get: async (k: string) => kv.get(k), set: async (k: string, v: unknown) => void kv.set(k, structuredClone(v)) } as any,
    tools: facade,
    link: { measure: async (c) => ({ bytes: 300 + JSON.stringify(c).length, limit: o.limit ?? 262_144 }), register: (c) => void registered.push(c) },
    talking: () => talking,
    logger: silent,
    onChange() {},
  });
  cleanup.push(() => tools.stop());
  return { tools, registered, called, kv, list, talk: (t: string[]) => (talking = t), names: () => Object.keys(registered.at(-1) ?? {}) };
}

describe("登録", () => {
  it("超えるものはオンにせず、オフはいつでもできる", async () => {
    const s = setup([tool("a"), tool("b", { description: "長".repeat(2_000) })], { limit: 1_500 });
    await s.tools.start();
    expect(await s.tools.turn(["a"], true)).toBeUndefined();
    expect(s.names()).toEqual(["karakuri.a", RESULT]);
    expect(await s.tools.turn(["b"], true)).toMatch(/上限を超える.*空きは/);
    expect((await s.tools.choices()).map((t) => t.on)).toEqual([true, false]);
    expect(await s.tools.turn(["a"], false)).toBeUndefined();
    expect(s.names()).toEqual([]);
  });

  it("後から説明が長くなって超えたら、前の内容のままにする", async () => {
    const s = setup([tool("a")], { limit: 1_500 });
    await s.tools.start();
    await s.tools.turn(["a"], true);
    const n = s.registered.length;
    s.list[0] = tool("a", { description: "長".repeat(2_000) });
    await s.tools.sync();
    expect(s.registered).toHaveLength(n);
    expect(s.tools.problem()).toContain("上限を超えました");
  });

  it("断られたら、最後に受け付けられた内容に戻し、同じものは送り直さない", async () => {
    const s = setup([tool("a"), tool("b")]);
    await s.tools.start();
    await s.tools.turn(["a"], true);
    s.tools.onRegistered(true);
    await s.tools.turn(["b"], true);
    s.tools.onRegistered(false);
    await s.tools.sync();
    expect(s.names()).toEqual(["karakuri.a", RESULT]);
    expect(s.tools.problem()).toContain("断った");
    expect(Object.keys(s.kv.get("tools-registered") as object)).toEqual(["karakuri.a", RESULT]);
    s.tools.onRegistered(false); // 前の内容でも断られた
    await s.tools.turn([], false).catch(() => {});
    expect(s.registered.some((c) => !Object.keys(c).length)).toBe(true);
  });
});

describe("呼び出し", () => {
  it("選んだ道具だけを呼び、承認の出し先を決める", async () => {
    const s = setup([tool("a"), tool("b")]);
    await s.tools.start();
    await s.tools.turn(["a"], true);
    await s.tools.setApproval({ mode: "talking", botId: "home" });
    expect(await s.tools.run("karakuri.a", { q: "x" })).toEqual({ ok: true, payload: { status: "done", result: "結果" } });
    expect(await s.tools.run("karakuri.b", { q: "x" })).toMatchObject({ ok: false });
    s.talk(["m", "m"]);
    await s.tools.run("karakuri.a", { q: "x" });
    s.talk(["m", "n"]);
    await s.tools.run("karakuri.a", { q: "x" });
    await s.tools.setApproval({ mode: "fixed", botId: "home" });
    s.talk(["m"]);
    await s.tools.run("karakuri.a", { q: "x" });
    expect(s.called.map((c) => c.approvalBotId)).toEqual(["home", "m", "home", "home"]);
    expect(s.called[0]).toMatchObject({ tool: "a", args: { q: "x" } });
  });

  it("待つものは番号を返し、後から取れる", async () => {
    const s = setup([tool("a")], { outcome: { status: "pending", callId: "ptc_1", reason: "approval" } });
    await s.tools.start();
    await s.tools.turn(["a"], true);
    expect(await s.tools.run("karakuri.a", { q: "x" })).toMatchObject({ ok: true, payload: { status: "pending", call_id: "ptc_1" } });
    expect(await s.tools.run(RESULT, { call_id: "ptc_1" })).toEqual({ ok: false, error: "拒否されました" });
    expect(await s.tools.run(RESULT, { call_id: "x" })).toMatchObject({ ok: false, error: expect.stringContaining("No such call_id") });
  });

  it("長い結果は、送れる大きさに収める", async () => {
    const s = setup([tool("a")], { outcome: { status: "done", content: [{ type: "text", text: "あ".repeat(90_000) }, { type: "image", mimeType: "image/png", data: "" }] } });
    await s.tools.start();
    await s.tools.turn(["a"], true);
    const r: any = await s.tools.run("karakuri.a", {});
    expect(r.payload.result.length * 6).toBeLessThan(256 * 1024);
    expect(r.payload.result).toContain("文字にできない結果が 1 件");
  });

  it("橋を通して、呼び出しと答えが往復する", async () => {
    const seen: any[] = [];
    const registered: boolean[] = [];
    const c = new MuseConnection({
      command: process.execPath,
      args: [fileURLToPath(new URL("./fake-bridge.mjs", import.meta.url))],
      env: {},
      logger: silent,
      onCommand: async (name, params) => (seen.push([name, params]), { ok: true, payload: { status: "done" } }),
      onRegistered: (ok) => void registered.push(ok),
    });
    cleanup.push(() => c.stop());
    c.register(toCommands([tool("a")], new Set(["a"])));
    c.start();
    await vi.waitFor(() => expect(registered).toEqual([true]), 5_000);
    expect(await c.measure({})).toEqual({ bytes: 302, limit: 262_144 });
    expect((await c.measure(toCommands([tool("a", { inputSchema: { properties: Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`k${i}`, { type: "string", description: "x".repeat(1_500) }])) } })], new Set(["a"]))))!.bytes).toBeGreaterThan(262_144);
    const r = await c.chat({ chat: null, text: 'call karakuri.a {"q":"x"}', holdSeconds: 0 });
    expect(seen).toEqual([["karakuri.a", { q: "x" }]]);
    expect(JSON.parse(r.text)).toMatchObject({ ok: true, payload: { status: "done" } });
  });
});

it("画面で選び、上限や使えない理由が出る", async () => {
  const s = setup([tool("a", { label: "検索" }), tool("d", { unavailable: "Bot ごとの設定が要ります" })]);
  await s.tools.start();
  const page = new ToolPage();
  const bots = [{ id: "m", name: "ミュー", allowed: true }];
  const text = async () => JSON.stringify(await page.blocks(s.tools, bots));
  expect(await text()).not.toContain("検索");
  expect(await page.action({ action: "tools-open:Web" }, s.tools)).toEqual({});
  expect(await text()).toContain("Bot ごとの設定が要ります");
  expect(await page.action({ action: "tools-all:Web" }, s.tools)).toEqual({ toast: "オンにしました" });
  expect(await text()).toContain("1 / 2");
  expect((await page.blocks(s.tools, bots)).at(-1)).toEqual({ type: "toolAccess", tools: ["a"] });
  expect(await text()).toContain("承認を出す Bot が決まっていません");
  await page.action({ action: "approval", values: { mode: "fixed", botId: "m" } }, s.tools);
  expect(await text()).not.toContain("決まっていません");
  expect(await page.action({ action: "tool:a" }, s.tools)).toEqual({ toast: "オフにしました" });
  expect(await page.action({ action: "save" }, s.tools)).toBeUndefined();
});

it("開いた道具は、押した提供元のすぐ下に出る", async () => {
  const s = setup(["A", "B", "C"].map((p) => tool(p.toLowerCase(), { provider: p })));
  await s.tools.start();
  const page = new ToolPage();
  await page.action({ action: "tools-open:B" }, s.tools);
  const [card] = (await page.blocks(s.tools, [])) as any[];
  const shown = card.blocks.filter((b: any) => b.type === "list" || b.type === "card").map((b: any) => (b.type === "card" ? b.title : b.items.map((i: any) => i.title).join()));
  expect(shown).toEqual(["▶ A,▼ B", "B の道具（押すとオン・オフ）", "▶ C"]);
  await page.action({ action: "tools-open:B" }, s.tools);
  expect(JSON.stringify(await page.blocks(s.tools, []))).not.toContain("B の道具");
});
