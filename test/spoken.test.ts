import type { PluginKv, PluginPostInput, PluginPostResult } from "@karakuri/plugin-sdk";
import { expect, it } from "vitest";
import { Spoken } from "../src/spoken.js";

const silent = { debug() {}, info() {}, warn() {}, error() {} };

function rig() {
  const m = new Map<string, unknown>();
  const kv: PluginKv = {
    get: async (k) => m.get(k) as never,
    set: async (k, v) => void m.set(k, v),
    delete: async (k) => m.delete(k),
    list: async (p = "") => [...m].filter(([k]) => k.startsWith(p)).map(([key, value]) => ({ key, value, updatedAt: "" })),
  };
  const posted: PluginPostInput[] = [];
  let answer: PluginPostResult = { accepted: true, messageId: "m" };
  let retries = 0;
  const s = new Spoken({ kv, logger: silent, botId: () => "muse", retry: () => retries++, onChange() {}, retryMs: 1, post: async (i) => (answer.accepted && posted.push(i), answer) });
  return { s, posted, texts: () => posted.map((p) => p.text), answer: (a: PluginPostResult) => (answer = a), retries: () => retries };
}
const item = (seq: number) => ({ seq, id: `id${seq}`, text: `発言${seq}` });

it("最初はこれまでの分を出さず、その後の分を順に 1 度だけ出す", async () => {
  const r = rig();
  await r.s.receive({ chat: null, items: [item(3)], last: 4 });
  expect(r.posted).toEqual([]);
  const b = { chat: null, items: [item(7), item(3), item(6)], last: 8 };
  await Promise.all([r.s.receive(b), r.s.receive(b)]);
  expect(r.texts()).toEqual(["発言6", "発言7"]);
  // チャットごとに別に数える
  await r.s.receive({ chat: "side", items: [item(9)], last: 9 });
  expect(r.posted).toHaveLength(2);
});

it("出せなかったものは見たことにせず、また試す", async () => {
  const r = rig();
  await r.s.receive({ chat: null, items: [], last: 1 });
  r.answer({ accepted: false, reason: "not_allowed" });
  await r.s.receive({ chat: null, items: [item(2)], last: 2 });
  expect(r.s.problem).toContain("プラグイン");
  await new Promise((f) => setTimeout(f, 10));
  expect(r.retries()).toBe(1);
  r.answer({ accepted: true, messageId: "m" });
  await r.s.receive({ chat: null, items: [item(2)], last: 2 });
  expect(r.texts()).toEqual(["発言2"]);
  expect(r.s.problem).toBeUndefined();
});

it("ネットワークで届いた文と返した文を出し、呼び直しでは増やさない", async () => {
  const r = rig();
  expect(await r.s.deliver({ text: "x" })).toMatchObject({ ok: false });
  expect(await r.s.deliver({ contact: "田中" })).toMatchObject({ ok: false });
  expect(await r.s.deliver({ contact: "田中", text: "金曜\n空いてる？" })).toMatchObject({ ok: true });
  await r.s.deliver({ contact: "田中", text: "金曜\n空いてる？" });
  await r.s.deliver({ contact: "田中", reply: "確認します" });
  expect(r.posted[0]!.dedupeKey).toBe(r.posted[1]!.dedupeKey);
  expect(r.texts()[0]).toBe("Muse ネットワークで「田中」から届きました。\n\n> 金曜\n> 空いてる？");
  expect(r.texts()[2]).toBe("Muse が「田中」に返しました。\n\n> 確認します");
  expect(await r.s.quote()).toContain("空いてる？");
  r.answer({ accepted: false, reason: "not_allowed" });
  expect(await r.s.deliver({ contact: "田中", text: "y" })).toMatchObject({ ok: false, error: expect.stringContaining("main chat") });
});

it("メインチャットの発言だけを、次の返事に 1 度添える", async () => {
  const r = rig();
  for (const chat of [null, "side"]) await r.s.receive({ chat, items: [], last: 0 });
  await r.s.receive({ chat: "side", items: [item(1)], last: 1 });
  expect(await r.s.quote()).toBe("");
  await r.s.receive({ chat: null, items: [item(2)], last: 2 });
  expect(await r.s.quote()).toContain("> 発言2");
  await r.s.quoted();
  expect(await r.s.quote()).toBe("");
});
