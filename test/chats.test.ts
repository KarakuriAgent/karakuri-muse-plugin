import type { PluginKv } from "@karakuri/plugin-sdk";
import { expect, it } from "vitest";
import { Chats, MAX_ADDED } from "../src/chats.js";

const store = () => {
  const m = new Map<string, unknown>();
  return { get: async (k: string) => m.get(k), set: async (k: string, v: unknown) => void m.set(k, v) } as unknown as PluginKv;
};

it("最初はメインチャットだけ。足した会話は再起動しても残り、メインは外せない", async () => {
  const kv = store();
  const c = new Chats(kv);
  await c.load();
  expect(c.list()).toEqual([{ id: "muse", name: "メインチャット", chat: null }]);
  const a = await c.add("仕事");
  await c.used(a.id, "work");
  const again = new Chats(kv);
  await again.load();
  expect(again.find(a.id)).toEqual({ ...a, botId: "work" });
  await again.remove("muse");
  await again.remove(a.id);
  expect(again.list().map((x) => x.id)).toEqual(["muse"]);
});

it("Bot がモデルを替えたら、前のチャットの届け先から外す", async () => {
  const c = new Chats(store());
  const a = await c.add("仕事");
  await c.used("muse", "b1");
  await c.used(a.id, "b2");
  await c.used(a.id, "b1");
  expect(c.list().map((x) => x.botId)).toEqual([undefined, "b1"]);
});

it("足せる数には上限がある", async () => {
  const c = new Chats(store());
  for (let i = 0; i < MAX_ADDED; i++) await c.add(`${i}`);
  await expect(c.add("x")).rejects.toThrow("まで");
});
