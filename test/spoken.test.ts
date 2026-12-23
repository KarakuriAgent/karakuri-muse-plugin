import type { PluginKv, PluginPostInput, PluginPostResult } from "@karakuri/plugin-sdk";
import { expect, it } from "vitest";
import { keepOdd, readOdd } from "../src/odd.js";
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
  const bots = new Map<string | null, string>([[null, "muse"], ["side", "work"]]);
  const s = new Spoken({ kv, logger: silent, botId: (chat) => bots.get(chat), retry: () => retries++, onChange() {}, retryMs: 1, post: async (i) => (answer.accepted && posted.push(i), answer) });
  return { s, kv, bots, posted, texts: () => posted.map((p) => p.text), answer: (a: PluginPostResult) => (answer = a), retries: () => retries };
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
  expect(r.s.problem()).toContain("プラグイン");
  await new Promise((f) => setTimeout(f, 10));
  expect(r.retries()).toBe(1);
  r.answer({ accepted: true, messageId: "m" });
  await r.s.receive({ chat: null, items: [item(2)], last: 2 });
  expect(r.texts()).toEqual(["発言2"]);
  expect(r.s.problem()).toBeUndefined();
});

it("それぞれのチャットの Bot に出す。まだだれも話していなければ、後からも出さない", async () => {
  const r = rig();
  r.bots.delete("side");
  for (const chat of [null, "side"]) await r.s.receive({ chat, items: [], last: 0 });
  for (const chat of [null, "side"]) await r.s.receive({ chat, items: [item(1)], last: 1 });
  r.bots.set("side", "work");
  await r.s.receive({ chat: "side", items: [item(1), item(2)], last: 2 });
  expect(r.posted.map((p) => [p.botId, p.text])).toEqual([["muse", "発言1"], ["work", "発言2"]]);
});

it("出せない型は、控えを 1 度だけ残し、文字がなければその旨を出す", async () => {
  const r = rig();
  const odd = (seq: number) => ({ seq, id: `id${seq}`, type: "message+image/png", at: 1_000 + seq, shape: { payload: "dict" } });
  await r.s.receive({ chat: null, items: [], last: 1, odd: [odd(1)] });
  expect((await readOdd(r.kv)).items).toEqual([]);
  r.answer({ accepted: false, reason: "not_allowed" });
  const b = { chat: null, items: [{ ...item(2), text: "" }], last: 2, odd: [odd(1), odd(2)] };
  await r.s.receive(b);
  r.answer({ accepted: true, messageId: "m" });
  await r.s.receive(b);
  expect(r.texts()).toEqual([expect.stringContaining("Muse アプリで見てください")]);
  expect(await readOdd(r.kv)).toEqual({ types: { "message+image/png": { count: 1, at: 1_002 } }, items: [{ ...odd(2), chat: null }] });
});

it("控えは、よく来る型で埋まらず、全部で 200 件まで", async () => {
  const { kv } = rig();
  const o = (seq: number, type: string) => ({ seq, id: "", type, at: seq, shape: "dict" });
  await keepOdd(kv, null, [o(1, "rare")]);
  for (let i = 0; i < 100; i += 10) await keepOdd(kv, null, Array.from({ length: 10 }, (_, n) => o(2 + i + n, "often")));
  let log = await readOdd(kv);
  expect(log.types.often!.count).toBe(100);
  expect(log.items).toHaveLength(31);
  expect(log.items[0]!.seq).toBe(101);
  expect(log.items.at(-1)!.type).toBe("rare");
  await keepOdd(kv, null, Array.from({ length: 300 }, (_, n) => o(200 + n, `t${n % 20}`)));
  log = await readOdd(kv);
  expect(log.items).toHaveLength(200);
});
