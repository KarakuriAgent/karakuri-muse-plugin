import type { PluginBotsFacade, PluginKv, PluginPostInput, PluginPostResult, PluginPostUpdate } from "@karakuri/plugin-sdk";
import { expect, it } from "vitest";
import { keepOdd, readOdd } from "../src/odd.js";
import { closedChoices } from "../src/cards.js";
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
  let hold: (i: PluginPostInput) => Promise<void> | undefined = () => undefined;
  const bots = new Map<string | null, string>([[null, "muse"], ["side", "work"]]);
  const updated: PluginPostUpdate[] = [];
  const removed: string[] = [];
  const reacted: unknown[] = [];
  const old: Awaited<ReturnType<PluginBotsFacade["posted"]>>["messages"] = [];
  const bots_ = {
    post: async (i: PluginPostInput) => (await hold(i), answer.accepted ? (posted.push(i), { ...answer, messageId: `m${posted.length}` }) : answer),
    update: async (u: PluginPostUpdate) => (updated.push(u), true),
    react: async (...a: unknown[]) => (reacted.push(a), true),
    remove: async (_b: string, id: string) => (removed.push(id), true),
    posted: async () => ({ messages: old }),
  };
  const s = new Spoken({ kv, logger: silent, botId: (chat) => bots.get(chat), retry: () => retries++, onChange() {}, retryMs: 1, liveMs: 20, bots: bots_, image: async (p) => (p.includes("lost") ? undefined : `data:image/png;base64,${p}`), file: async (p) => (p.includes("lost") ? undefined : `b64:${p}`) });
  return { s, kv, bots, reacted, posted, updated, removed, old, texts: () => posted.map((p) => p.text), answer: (a: PluginPostResult) => (answer = a), retries: () => retries, hold: (f: typeof hold) => (hold = f) };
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

it("Muse が履歴を作り直して番号が小さくなったら、残っている分を出し直す", async () => {
  const r = rig();
  await r.s.receive({ chat: null, items: [], last: 7_000 });
  await r.s.receive({ chat: null, items: [item(7_001)], last: 7_001 });
  // 作り直した後。Muse アプリでのやりとりも出す。karakuri から送った発言と、対応していない型は出し直さない
  await r.s.receive({
    chat: null,
    items: [
      { seq: 3, id: "k3", ref: "k3", user: true, text: "karakuri から" },
      { seq: 4, id: "r4", ref: "r4", to: "k3", text: "流した返事" },
      { seq: 5, id: "u5", ref: "u5", user: true, app: true, text: "アプリから" },
      { seq: 6, id: "r6", ref: "r6", to: "u5", app: true, text: "返事" },
      item(8),
    ],
    last: 9,
    odd: [odd(7)],
  });
  expect(r.texts()).toEqual(["発言7001", "アプリから", "返事", "発言8"]);
  expect(await r.kv.get("seen:main")).toBe(9);
  expect(await r.kv.get("raw:main")).toBe(9);
  // その後は、新しい番号で続ける
  await r.s.receive({ chat: null, items: [item(8), { seq: 10, id: "u10", ref: "u10", user: true, app: true, text: "またアプリから" }, item(11)], last: 11 });
  expect(r.texts()).toEqual(["発言7001", "アプリから", "返事", "発言8", "またアプリから", "発言11"]);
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

const odd = (seq: number, data: unknown = { n: seq }, type = "card") => ({ seq, id: `id${seq}`, type, at: 1_000 + seq, shape: { payload: "dict" }, data });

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
  expect(r.texts()[0]).toBe('対応していない型：`card`\n\n```json\n{\n  "n": 2\n}\n```');
  expect(r.texts()[1]).toBe("発言3");
  expect(r.texts()[2]).toMatch(/"n": 3[^]*"n": 4[^]*"n": 5/);
  const log = await readOdd(r.kv);
  expect(log.types).toEqual({ card: { count: 4, at: 1_005 } });
  expect(JSON.stringify(log)).not.toContain("data");
});

it("前の版から上げたら、履歴に残っている対応していないものも出す。発言は出し直さない", async () => {
  const r = rig();
  await r.kv.set("seen:main", 9);
  const b = { chat: null, items: [item(8)], last: 9, odd: [odd(7), odd(8)] };
  await r.s.receive(b);
  await r.s.receive(b);
  expect(r.texts()).toEqual([expect.stringMatching(/"n": 7[^]*"n": 8/)]);
  expect(await r.kv.get("seen:main")).toBe(9);
});

it("受信にだけ流れたものは、間を空けてまとめて出し、出せなければ残しておく", async () => {
  const r = rig();
  await r.kv.set("seen:main", 0);
  const live = (n: number) => ({ ...odd(0, { live: n }), id: `live:${n}` });
  const send = (...ns: number[]) => r.s.receive({ chat: null, items: [], last: 0, live: ns.map(live) });
  r.answer({ accepted: false, reason: "not_allowed" });
  await send(1);
  r.answer({ accepted: true, messageId: "m" });
  await send(2);
  expect(r.texts()).toEqual([expect.stringMatching(/"live": 1[^]*"live": 2/)]);
  await send(3);
  await send(4);
  expect(r.posted).toHaveLength(1);
  await new Promise((f) => setTimeout(f, 60));
  expect(r.texts().slice(1)).toEqual([expect.stringMatching(/"live": 3[^]*"live": 4/)]);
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

const option = (seq: number, text = "どうする？") => ({
  ...odd(seq, { seq, display_text: text, payload: { metadata: { display_tag: { action: {} } }, widgets: [{ kind: "option", data: { options: ["はい", "いいえ"] } }] } }, "message+option"),
});
const widget = (seq: number, kind: string, data: object) => odd(seq, { seq, payload: { kind, data } }, "delta.presentation");
const image = (seq: number, path = "a.webp") => widget(seq, "image", { images: [{ label: "漫画", path: `sandbox://workspace/${path}` }] });
const link = (seq: number) => widget(seq, "external_link", { url: "https://luma.com/x", fallback_text: "[集まり](https://luma.com/x)" });

it("選択肢・画像・リンクを、発言に添えて出す。知っている飾りは出さない", async () => {
  const r = rig();
  await r.kv.set("seen:main", 0);
  await r.s.receive({
    chat: null,
    items: [{ ...item(1), text: "どうする？" }, item(4)],
    last: 6,
    odd: [option(1), image(2), image(3, "lost.webp"), odd(4, { payload: { metadata: { display_tag: {} } } }, "message+action"), link(5), odd(6, {}, "model_lock.updated")],
  });
  expect(r.posted.map((p) => [p.text, p.card?.blocks])).toEqual([
    ["どうする？", [{ type: "choices", options: ["はい", "いいえ"] }]],
    ["画像：漫画", [{ type: "image", url: "data:image/png;base64,workspace/a.webp", alt: "漫画" }]],
    ["画像：漫画", [expect.objectContaining({ type: "text", style: "muted" })]],
    ["発言4", undefined],
    ["[集まり](<https://luma.com/x>)", undefined],
  ]);
  expect(r.posted[0]!.card!.waiting).toBe(true);
});

it("ファイルは保存ボタンで出し、取り寄せられなければ名前だけにする。前に生で出したものは置き換える", async () => {
  const r = rig();
  await r.kv.set("seen:main", 0);
  await r.kv.set("upgraded:main", 5);
  const live = (seq: number, name: string) => odd(seq, { payload: { kind: "file", data: { file: { label: name, mime: "text/plain", path: `sandbox://workspace/${name}` } } } }, "delta.presentation");
  const raw = (o: { type: string; data?: unknown }) => `対応していない型：\`${o.type}\`\n\n\`\`\`json\n${JSON.stringify(o.data, null, 2)}\n\`\`\``;
  r.old.push({ id: "old", text: [raw(live(1, "a.sh")), raw(live(2, "b.json"))].join("\n\n"), at: "" });
  await r.s.receive({ chat: null, items: [], last: 4, odd: [live(3, "c.sh"), live(4, "lost.sh")] });
  const block = (name: string) => ({ type: "file", name, mimeType: "text/plain", data: `b64:workspace/${name}` });
  expect(r.updated).toEqual([{ botId: "muse", messageId: "old", text: "ファイル：a.sh\n\nファイル：b.json", card: { blocks: [block("a.sh"), block("b.json")] } }]);
  expect(r.posted.map((p) => [p.text, p.card?.blocks])).toEqual([
    ["ファイル：c.sh", [block("c.sh")]],
    ["ファイル：lost.sh", [expect.objectContaining({ type: "text", style: "muted" })]],
  ]);
});

it("動画は保存ボタンで出し、大きすぎるものは取り寄せずに名前と大きさだけにする。前に生で出したものは置き換える", async () => {
  const r = rig();
  await r.kv.set("seen:main", 0);
  await r.kv.set("upgraded:main", 6);
  const video = (seq: number, name: string, byte_len: number) => widget(seq, "video", { videos: [{ label: name, mime: "video/mp4", byte_len, path: `sandbox://workspace/${name}.mp4` }] });
  const big = video(1, "全員集合", 400 * 1024 * 1024);
  r.old.push({ id: "old", text: `対応していない型：\`${big.type}\`\n\n\`\`\`json\n${JSON.stringify(big.data, null, 2)}\n\`\`\``, at: "" });
  await r.s.receive({ chat: null, items: [], last: 2, odd: [video(2, "短い", 23_444_484)] });
  expect(r.updated).toEqual([{ botId: "muse", messageId: "old", text: "動画：全員集合", card: { blocks: [{ type: "text", text: expect.stringContaining("400 MB"), style: "muted" }] } }]);
  expect(r.posted.map((p) => [p.text, p.card?.blocks])).toEqual([["動画：短い", [{ type: "file", name: "短い.mp4", mimeType: "video/mp4", data: "b64:workspace/短い.mp4" }]]]);
});

it("ほかの Muse との共有とフィードの中身の変化はお知らせにし、確認待ちは出さない", async () => {
  const r = rig();
  await r.kv.set("seen:main", 0);
  const peer = (kind: string) => ({ ...odd(0, { payload: { activity_id: "a", kind } }, "peer.activity_added"), id: kind });
  const live = [peer("file_shared"), peer("link_shared"), { ...odd(0, { payload: { kind: "units_changed" } }, "feed.updated"), id: "feed" }, odd(0, { payload: {} }, "task.status:pending_user_confirmation")];
  await r.s.receive({ chat: null, items: [], last: 0, live });
  expect(r.posted.map((p) => [p.text, p.notice])).toEqual([["📎 ほかの Muse とファイルを共有しました", true], ["🔗 ほかの Muse とリンクを共有しました", true], ["📰 Muse アプリのフィードの中身が変わりました", true]]);
});

it("スペース・つながりの申し込み・音声・リアクションを出し、中身のない知らせは出さない。前に生で出したものも直す", async () => {
  const r = rig();
  const raw = (o: { type: string; data?: unknown }) => `対応していない型：\`${o.type}\`\n\n\`\`\`json\n${JSON.stringify(o.data, null, 2)}\n\`\`\``;
  const peer = (kind: string) => ({ ...odd(0, { payload: { activity_id: "a", kind } }, "peer.activity_added"), id: `peer:${kind}` });
  const react = (...emoji: string[]) => ({ ...odd(0, { payload: { reactions: emoji.map((e) => ({ emoji: e })) } }, "reactions.updated"), id: `react:${emoji.join()}` });
  const space = widget(1, "shared_space", { title: "おすすめの本", sender_name: "たろう" });
  const invite = (seq: number, url: string) => widget(seq, "pairing_launcher", { action: "accept", body: "\u2068持ち主\u2069さん、申し込みです", invitation_url: url });
  const audio = widget(3, "audio", { audio: { label: "週次", mime: "audio/mpeg", byte_len: 10, path: "sandbox://workspace/w.mp3" } });
  const good = invite(2, "https://muse.ai/peer/accept#x");
  const file = { type: "file", name: "週次.mp3", mimeType: "audio/mpeg", data: "b64:workspace/w.mp3" };
  const card = { title: "つながりの申し込み", blocks: [{ type: "markdown", text: expect.stringContaining("(<https://muse.ai/peer/accept#x>)") }] };

  await r.kv.set("seen:side", 0);
  await r.kv.set("upgraded:side", 8);
  r.old.push(
    { id: "empty", text: [peer(""), peer("")].map(raw).join("\n\n"), at: "" },
    { id: "space", text: [peer("space_shared"), peer("invitation_received")].map(raw).join("\n\n"), at: "" },
    { id: "react", text: raw(react("😂")), at: "" },
    { id: "invite", text: raw(good), at: "" },
    { id: "audio", text: raw(audio), at: "" },
  );
  await r.s.receive({ chat: "side", items: [], last: 4, odd: [space, good, audio, invite(4, "https://evil.example/")], live: [peer(""), peer("invitation_received"), peer("space_shared"), react("😂", "👍"), react()] });
  expect(r.removed).toEqual(["empty", "space"]);
  expect(r.updated).toEqual([
    { botId: "work", messageId: "react", text: "😂 リアクションが付きました", card: null, notice: true },
    { botId: "work", messageId: "invite", text: "持ち主さん、申し込みです", card },
    { botId: "work", messageId: "audio", text: "音声：週次", card: { blocks: [file] } },
  ]);
  expect(r.posted.map((p) => [p.botId, p.text, p.card?.blocks, p.notice])).toEqual([
    ["muse", "🤝 つながりの申し込みが届きました", undefined, true],
    ["muse", "🗂 ほかの Muse とスペースを共有しました", undefined, true],
    ["work", "😂 👍 リアクションが付きました", undefined, true],
    ["work", "🗂 スペース「おすすめの本」（たろう）\nMuse アプリで開けます", undefined, undefined],
    ["work", "持ち主さん、申し込みです", card.blocks, undefined],
    ["work", "音声：週次", [file], undefined],
    ["work", expect.stringMatching(/^対応していない型[^]*evil/), undefined, undefined],
  ]);
});

it("知らない形の部品と、危ないリンクは、届いたまま出す", async () => {
  const r = rig();
  await r.kv.set("seen:main", 0);
  await r.s.receive({ chat: null, items: [], last: 2, live: [odd(0, { payload: { kind: "confirm_needed" } }, "peer.activity_added"), odd(0, {}, "node.connected")], odd: [widget(1, "map", {}), widget(2, "external_link", { url: "javascript:x" })] });
  expect(r.texts()).toEqual([expect.stringMatching(/^対応していない型[^]*"map"[^]*javascript:x/)]);
});

it("知っておけば足りる出来事は、メインの Bot にお知らせで出し、ほかの状態は届いたまま出す。前に出したものは直す", async () => {
  const r = rig();
  await r.kv.set("seen:main", 0);
  await r.kv.set("upgraded:main", 3);
  const feed = odd(0, { payload: { kind: "edition_published" } }, "feed.updated");
  const on = odd(0, { payload: { provider: "threads", status: "connected" } }, "connectors.updated");
  const off = odd(0, { payload: { provider: "threads", status: "disconnected" } }, "connectors.updated");
  const raw = (o: typeof feed) => `対応していない型：\`${o.type}\`\n\n\`\`\`json\n${JSON.stringify(o.data, null, 2)}\n\`\`\``;
  r.old.push({ id: "feed", text: raw(feed), at: "" }, { id: "on", text: [raw(on), raw(on)].join("\n\n"), at: "" }, { id: "off", text: raw(off), at: "" });
  await r.s.receive({ chat: null, items: [], last: 0, live: [feed, { ...on, id: "on" }, { ...off, id: "off" }] });
  const feedText = "📰 Muse アプリのフィードが新しくなりました";
  const onText = "🔌 threads と連携しました";
  expect(r.removed).toEqual([]);
  expect(r.updated).toEqual([
    { botId: "muse", messageId: "feed", text: feedText, card: null, notice: true },
    { botId: "muse", messageId: "on", text: `${onText}\n\n${onText}`, card: null, notice: true },
  ]);
  expect(r.posted.map((p) => [p.text, p.notice])).toEqual([[feedText, true], [onText, true], [raw(off), undefined]]);

  // ほかのチャットに届いた同じものは、メインの Bot に同じキーで渡す（本体が 2 度目を断る）。前に出した分は消す
  await r.kv.set("seen:side", 0);
  await r.s.receive({ chat: "side", items: [], last: 0, live: [feed] });
  expect(r.posted.at(-1)).toMatchObject({ botId: "muse", dedupeKey: r.posted[0]!.dedupeKey });
  expect(r.removed).toEqual(["feed", "on"]);
});

it("目標の更新と定期の作業は短いお知らせにし、失敗や終わった目標は届いたまま出す。出せなくても発言は止めない", async () => {
  const r = rig();
  await r.kv.set("seen:main", 0);
  const goal = (status: string) => odd(0, { payload: { goal: { emoji: "🎯", title: "成長戦略", summary: "再生 15 回", status }, updates: [{ title: "前の記録" }] } }, "goal.updated");
  const task = (status: string) => odd(0, { payload: { job_id: "朝の確認", kind: "runs", status } }, "tasks.updated");
  const live = [goal("active"), task("running"), task("succeeded"), task("failed"), goal("completed")].map((o, n) => ({ ...o, id: `n${n}` }));
  await r.s.receive({ chat: null, items: [], last: 0, live });
  expect(r.posted.filter((p) => p.notice).map((p) => p.text)).toEqual(["🎯 目標の更新「成長戦略」\n再生 15 回", "⏱ 定期の作業を始めました：朝の確認", "⏱ 定期の作業が終わりました：朝の確認"]);
  expect(r.posted.filter((p) => !p.notice).map((p) => p.text)).toEqual([expect.stringMatching(/"failed"[^]*"completed"/)]);
  r.answer({ accepted: false, reason: "rate_limited" });
  await r.s.receive({ chat: null, items: [], last: 0, live: [goal("active")] });
  expect(r.s.problem()).toBeUndefined();
});

it("選択肢の後に持ち主が何か言ったら、ボタンを外す", async () => {
  const r = rig();
  await r.kv.set("seen:main", 0);
  await r.s.receive({ chat: null, items: [], last: 3, odd: [option(3)], users: [{ seq: 2, text: "いいえ" }] });
  expect(r.posted[0]!.text).toBe("選択肢：はい / いいえ");
  expect(r.updated).toEqual([]);
  await r.s.receive({ chat: null, items: [], last: 4, users: [{ seq: 2, text: "いいえ" }, { seq: 4, text: "はい" }] });
  expect(r.updated).toEqual([{ botId: "muse", messageId: "m1", card: closedChoices(["はい", "いいえ"], "はい") }]);
  await r.s.receive({ chat: null, items: [], last: 5, users: [{ seq: 4, text: "はい" }] });
  expect(r.updated).toHaveLength(1);
});

it("選択肢がいくつもあれば、答えた質問だけを閉じる。ほかのことを言ったら、すべて閉じる", async () => {
  const r = rig();
  await r.kv.set("seen:main", 0);
  const ask = (seq: number, ...options: string[]) => widget(seq, "option", { options });
  await r.s.receive({ chat: null, items: [{ ...item(1), text: "ランキングに\n参加する？" }, { ...item(2), text: "リストは？" }, { ...item(3), text: "次は？" }], last: 3, odd: [ask(1, "する", "しない"), ask(2, "見る", "しない"), ask(3, "はい")] });
  const users = [{ seq: 4, text: "> ランキングに 参加する？\n\nしない" }];
  await r.s.receive({ chat: null, items: [], last: 4, users });
  expect(r.updated).toEqual([{ botId: "muse", messageId: "m1", card: closedChoices(["する", "しない"], "しない") }]);
  users.push({ seq: 5, text: "見る" });
  await r.s.receive({ chat: null, items: [], last: 5, users });
  expect(r.updated.slice(1)).toEqual([{ botId: "muse", messageId: "m2", card: closedChoices(["見る", "しない"], "見る") }]);
  users.push({ seq: 6, text: "やっぱりいい" });
  await r.s.receive({ chat: null, items: [], last: 6, users });
  expect(r.updated.slice(2)).toEqual([{ botId: "muse", messageId: "m3", card: closedChoices(["はい"]) }]);
});

it("リアクションは karakuri の同じ発言に付け外しし、見つからなければお知らせにする", async () => {
  const r = rig();
  await r.kv.set("seen:main", 0);
  for (const [messageId, text] of [["k1", "うん"], ["k2", "話しすぎ"], ["k3", "うん"]] as const) await r.s.sent(null, { text, botId: "muse", messageId });
  const users = [{ seq: 1, id: "u1", text: "うん" }, { seq: 2, id: "u2", text: "話しすぎ" }, { seq: 3, id: "u3", text: "うん" }, { seq: 4, id: "u4", text: "アプリから" }];
  const react = (n: number, message: string, ...emoji: string[]) => ({ ...odd(0, { payload: { reactions: emoji.map((e) => ({ emoji: e })) } }, "reactions.updated"), id: `r${n}`, message });
  await r.s.receive({ chat: null, items: [], last: 4, users, live: [react(1, "u1", "👍"), react(2, "u2", "😂"), react(3, "u2"), react(4, "u4", "🎉"), react(5, "none", "👀")] });
  expect(r.reacted).toEqual([["muse", "k1", ["👍"]], ["muse", "k2", ["😂"]], ["muse", "k2", []]]);
  expect(r.posted.map((p) => [p.text, p.notice])).toEqual([["🎉 リアクションが付きました", true], ["👀 リアクションが付きました", true]]);
  expect(JSON.stringify(await r.kv.list("sent:"))).not.toContain("話しすぎ");
});

it("確認を 1 度だけ出し、答えが出たら書き換える", async () => {
  const r = rig();
  const display = {
    card_title: "写真を受け取りますか？",
    action_description: "承認するまで開きません。",
    request_preview_document: { blocks: [{ type: "fields", rows: [{ label: "送信元", value: "めい" }] }, { type: "attachments", items: [{ kind: "image", file_name: "a.webp", resource: { url: "sandbox://workspace/p.jpg" } }] }, { type: "new" }] },
  };
  const ask = (id: string, more = {}) => ({ approval_id: id, scope: { session_scope_id: "side" }, status: "pending", display, ...more });
  const snap = (chat: string | null, pending: object[], recent: object[] = []) =>
    r.s.receive({ chat, items: [], last: 0, live: [odd(0, { payload: { pending_approvals: pending, recent_approvals: recent } }, "approvals.snapshot")] });
  await snap(null, [ask("a"), ask("b")], [ask("old", { status: "approved" })]);
  await snap("side", [ask("a"), ask("b")]);
  expect(r.posted.map((p) => [p.botId, p.text])).toEqual(Array(2).fill(["work", "Muse が確認を求めています：写真を受け取りますか？"]));
  expect(r.posted[0]!.card).toMatchObject({ waiting: true, title: "写真を受け取りますか？" });
  expect(r.posted[0]!.card!.blocks.map((b) => b.type)).toEqual(["text", "table", "image", "text", "markdown"]);
  await snap(null, [], [ask("a", { status: "approved" })]);
  expect(r.updated.map((u) => [u.messageId, u.text])).toEqual([
    ["m1", "Muse の確認：写真を受け取りますか？（許可しました）"],
    ["m2", "Muse の確認：写真を受け取りますか？（もう待っていません（期限切れか、取り消し））"],
  ]);
  await snap(null, []);
  expect(r.updated).toHaveLength(2);
  // 形の分からない確認は、届いたまま出す
  await r.s.receive({ chat: null, items: [], last: 0, live: [odd(0, { payload: { what: 1 } }, "approval.requested")] });
  expect(r.texts().at(-1)).toContain("approval.requested");
});

it("返事が終わるのを待っている発言があっても、確認は先に出す", async () => {
  const r = rig();
  await r.kv.set("seen:main", 0);
  let release = () => {};
  const held = new Promise<void>((ok) => (release = ok));
  r.hold((p) => (p.now ? undefined : held));
  const said = r.s.receive({ chat: null, items: [item(1)], last: 1 });
  const ask = { approval_id: "a", status: "pending", display: { card_title: "ルールを更新しますか？" } };
  const asked = r.s.receive({ chat: null, items: [], last: 1, live: [odd(0, { payload: { pending_approvals: [ask] } }, "approvals.snapshot")] });
  await new Promise((f) => setTimeout(f, 10));
  expect(r.posted.map((p) => [p.text, p.now])).toEqual([["Muse が確認を求めています：ルールを更新しますか？", true]]);
  release();
  await Promise.all([said, asked]);
  expect(r.texts()).toEqual([expect.stringContaining("ルールを更新"), "発言1"]);
});

it("待っている確認のうち、前の版が出したカードに、Muse を開くリンクを 1 度だけ付ける", async () => {
  const r = rig();
  await r.kv.set("seen:main", 0);
  await r.kv.set("approvals", { a: { botId: "muse", messageId: "old", title: "更新？" } });
  const ask = { approval_id: "a", status: "pending", display: { card_title: "更新？" } };
  const b = { chat: null, items: [], last: 0, live: [odd(0, { payload: { pending_approvals: [ask] } }, "approvals.snapshot")] };
  await r.s.receive(b);
  await r.s.receive(b);
  expect(r.posted).toEqual([]);
  expect(r.updated).toEqual([{ botId: "muse", messageId: "old", card: { title: "更新？", waiting: true, blocks: [{ type: "markdown", text: expect.stringContaining("(https://muse.ai/)") }] } }]);
});

it("前の版が生のまま出した発言を、カードに置き換えるか、消す", async () => {
  const r = rig();
  await r.kv.set("seen:main", 9);
  const raw = (o: { type: string; data?: unknown }, json = JSON.stringify(o.data, null, 2)) => `対応していない型：\`${o.type}\`\n\n\`\`\`json\n${json}\n\`\`\``;
  const cut = '{\n  "pending_approvals": [],\n  "x\n…（長いため、ここまで）';
  const put = (id: string, ...t: string[]) => r.old.push({ id, text: t.join("\n\n"), at: "" });
  const lock = { type: "model_lock.updated", data: {} };
  put("gone", raw(lock), raw({ type: "approvals.snapshot" }, cut));
  put("mixed", raw(option(3)), raw(link(4)), raw(odd(5)), raw(lock));
  put("pic", raw(image(6)));
  put("same", raw(odd(7)));
  put("said", "どうする？");
  const b = { chat: null, items: [], last: 9, users: [{ seq: 8, text: "うす" }] };
  await r.s.receive(b);
  await r.s.receive(b);
  expect(r.removed).toEqual(["gone"]);
  expect(r.updated).toEqual([
    { botId: "muse", messageId: "said", card: closedChoices(["はい", "いいえ"]) },
    { botId: "muse", messageId: "mixed", text: `[集まり](<https://luma.com/x>)\n\n${raw(odd(5))}`, card: null },
    { botId: "muse", messageId: "pic", text: "画像：漫画", card: { blocks: [{ type: "image", url: "data:image/png;base64,workspace/a.webp", alt: "漫画" }] } },
  ]);
  expect(r.posted).toEqual([]);
});

it("0.4.0 で残ったものを見直す。途中で切れた確認はカードにして答えを書き、画像は履歴からやり直す", async () => {
  const r = rig();
  await r.kv.set("seen:main", 9);
  await r.kv.set("seen:side", 9);
  await r.kv.set("upgraded:main", true);
  await r.kv.set("raw:main", 9);
  const ask = { approval_id: "a", status: "pending", scope: { session_scope_id: "unknown" }, display: { card_title: "つなぐ？ }]\"", action_description: "知っている人だけ" } };
  const cut = JSON.stringify({ payload: { pending_approvals: [ask], recent_approvals: [{ x: 1 }] } }, null, 2).slice(0, -20);
  const note = "ほかの Muse とのやりとりで、確認が要ることがあります。Muse アプリで見てください";
  const raw = `対応していない型：\`approvals.snapshot\`\n\n\`\`\`json\n${cut}\n…（長いため、ここまで）\n\`\`\``;
  r.old.push({ id: "note", text: note, at: "" }, { id: "ask", text: `${note}\n\n${raw}`, at: "" }, { id: "pic", text: "画像：漫画", at: "" });
  // 答えの入った一覧が、先に別のチャットへ届いていても分かる
  await r.s.receive({ chat: "side", items: [], last: 9, live: [odd(0, { payload: { pending_approvals: [], recent_approvals: [{ ...ask, status: "approved" }] } }, "approvals.snapshot")] });
  r.updated.length = r.removed.length = 0;
  await r.s.receive({ chat: null, items: [], last: 9, odd: [image(5)] });
  expect(r.removed).toEqual(["note"]);
  expect(r.updated.map((u) => [u.messageId, u.text])).toEqual([["pic", undefined], ["ask", expect.stringContaining("確認を求めています：つなぐ？")], ["ask", expect.stringContaining("（許可しました）")]]);
  expect(r.updated[0]!.card!.blocks[0]!.type).toBe("image");
  await r.s.receive({ chat: null, items: [], last: 9, odd: [image(5)] });
  expect(r.updated).toHaveLength(3);
  expect(r.posted).toEqual([]);
});

it("0.4 が自前で組んだ選択肢を本体の選択肢に直し、目印を消す", async () => {
  const r = rig();
  await r.kv.set("seen:main", 9);
  await r.kv.set("upgraded:main", 2);
  const text = (t: string) => ({ type: "text" as const, text: t });
  const list = text("・はい\n・いいえ");
  r.old.push(
    { id: "a", text: "どう？\n\n[[hatch_widget:widget-1]]", at: "", card: { blocks: [list, { ...text("この選択肢は、もう過ぎています"), style: "muted" }] } },
    { id: "b", text: "次は？", at: "", card: { blocks: [list, { ...text("「はい」と答えました"), style: "muted" }] } },
    { id: "c", text: "ほか", at: "", card: { blocks: [list] } },
    { id: "d", text: "ふつう", at: "" },
  );
  await r.s.receive({ chat: null, items: [], last: 9 });
  expect(r.updated).toEqual([
    { botId: "muse", messageId: "a", text: "どう？", card: { blocks: [{ type: "choices", options: ["はい", "いいえ"], closed: true }] } },
    { botId: "muse", messageId: "b", card: { blocks: [{ type: "choices", options: ["はい", "いいえ"], answer: "はい", closed: true }] } },
  ]);
  expect(r.removed).toEqual([]);
});

it("Muse アプリでのやりとりは出し、karakuri から送った発言と流した返事は出さない。覚える前に送ったものも印で見分ける", async () => {
  const r = rig();
  await r.s.receive({ chat: null, items: [], last: 1 });
  await r.s.mine({ chat: null, ids: ["k1"], streamed: ["kr1"] });
  await r.s.mine({ chat: null, ids: ["k2"], streamed: [] });
  await r.s.receive({
    chat: null,
    last: 9,
    items: [
      { seq: 2, id: "a1", ref: "a1", user: true, app: true, text: "アプリから" },
      { seq: 3, id: "assistant-msg-ar1", ref: "ar1", to: "a1", app: true, text: "アプリへの返事" },
      // 覚える前に karakuri から送ったもの。印がないので出さない
      { seq: 3.5, id: "k0", ref: "k0", user: true, text: "前に karakuri から" },
      { seq: 3.6, id: "assistant-msg-kr0", ref: "kr0", to: "k0", text: "前の返事" },
      { seq: 4, id: "k1", ref: "k1", user: true, text: "karakuri から" },
      { seq: 5, id: "assistant-msg-kr1", ref: "kr1", to: "k1", text: "流した返事" },
      { seq: 6, id: "assistant-msg-kr1b", ref: "kr1b", to: "k1", text: "後から届いた報告" },
      { seq: 7, id: "k2", ref: "k2", user: true, text: "止めた発言" },
      { seq: 8, id: "assistant-msg-kr2", ref: "kr2", to: "k2", text: "止めた後の返事" },
      { seq: 9, id: "a2", ref: "a2", user: true, app: true, text: "" },
    ],
  });
  expect(r.posted.map((p) => [p.text, p.asUser ?? false, p.sourceName])).toEqual([
    ["アプリから", true, "Muse アプリ"],
    ["アプリへの返事", false, "Muse"],
    ["後から届いた報告", false, "Muse"],
    ["止めた後の返事", false, "Muse"],
    ["（文字のない発言です。Muse アプリで見てください）", true, "Muse アプリ"],
  ]);
});
