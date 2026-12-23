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
  const s = new Spoken({ kv, logger: silent, botId: (chat) => bots.get(chat), retry: () => retries++, onChange() {}, retryMs: 1, liveMs: 20, post: async (i) => (answer.accepted && posted.push(i), answer) });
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

const odd = (seq: number, raw = `{"n":${seq}}`) => ({ seq, id: `id${seq}`, type: "card", at: 1_000 + seq, shape: { payload: "dict" }, raw });

it("対応していない型は、届いたままのデータを 1 度だけ出し、控えには中身を残さない", async () => {
  const r = rig();
  await r.s.receive({ chat: null, items: [], last: 1, odd: [odd(1)] });
  expect(r.posted).toEqual([]);
  r.answer({ accepted: false, reason: "not_allowed" });
  // 2 は文字なし、3 は文字もある、4 と 5 は発言ではないもの
  const b = { chat: null, items: [{ ...item(2), text: "" }, item(3)], last: 5, odd: [1, 2, 3, 4, 5].map((n) => odd(n)) };
  await r.s.receive(b);
  r.answer({ accepted: true, messageId: "m" });
  await r.s.receive(b);
  await r.s.receive(b);
  expect(r.posted).toHaveLength(3);
  expect(r.texts()[0]).toBe('対応していない型：`card`\n\n```json\n{"n":2}\n```');
  expect(r.texts()[1]).toBe("発言3");
  expect(r.texts()[2]).toMatch(/"n":3[^]*"n":4[^]*"n":5/);
  const log = await readOdd(r.kv);
  expect(log.types).toEqual({ card: { count: 4, at: 1_005 } });
  expect(JSON.stringify(log)).not.toContain("raw");
});

it("前の版から上げたら、履歴に残っている対応していないものも出す。発言は出し直さない", async () => {
  const r = rig();
  await r.kv.set("seen:main", 9);
  const b = { chat: null, items: [item(8)], last: 9, odd: [odd(7), odd(8)] };
  await r.s.receive(b);
  await r.s.receive(b);
  expect(r.texts()).toEqual([expect.stringMatching(/"n":7[^]*"n":8/)]);
  expect(await r.kv.get("seen:main")).toBe(9);
});

it("受信にだけ流れたものは、間を空けてまとめて出し、出せなければ残しておく", async () => {
  const r = rig();
  await r.kv.set("seen:main", 0);
  const live = (n: number) => ({ ...odd(0, `{"live":${n}}`), id: `live:${n}` });
  const send = (...ns: number[]) => r.s.receive({ chat: null, items: [], last: 0, live: ns.map(live) });
  r.answer({ accepted: false, reason: "not_allowed" });
  await send(1);
  r.answer({ accepted: true, messageId: "m" });
  await send(2);
  expect(r.texts()).toEqual([expect.stringMatching(/"live":1[^]*"live":2/)]);
  await send(3);
  await send(4);
  expect(r.posted).toHaveLength(1);
  await new Promise((f) => setTimeout(f, 60));
  expect(r.texts().slice(1)).toEqual([expect.stringMatching(/"live":3[^]*"live":4/)]);
  expect((await readOdd(r.kv)).types.card!.count).toBe(4);
});

it("まとめると長すぎるものは、分けて出す", async () => {
  const r = rig();
  await r.kv.set("seen:main", 0);
  await r.s.receive({ chat: null, items: [], last: 2, odd: [odd(1, "x".repeat(20_000)), odd(2, "y".repeat(20_000))] });
  expect(r.posted).toHaveLength(2);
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
