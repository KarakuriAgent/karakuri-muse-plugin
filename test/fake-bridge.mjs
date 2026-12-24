// py/bridge.py の代わり。本文の最初の語で動きを変える
import { createInterface } from "node:readline";
const out = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
let awake = process.env.ASLEEP !== "1";
const held = [];
const calls = new Map();
const LIMIT = Number(process.env.LIMIT ?? 262144);
out({ event: "state", state: "connecting" });
out({ event: "state", state: awake ? "connected" : "asleep", muse: "テスト" });
const go = ({ id, text, session, images }) => {
  out({ id, event: "sending" });
  if (text.startsWith("crash")) process.exit(3);
  out({ id, event: "ack" });
  if (text.startsWith("late-crash")) process.exit(3);
  if (text.startsWith("call ")) {
    const [, name, ...rest] = text.split(" ");
    calls.set(`c${id}`, (r) => out({ id, event: "done", text: JSON.stringify(r), rewritten: true }));
    return out({ event: "command", call: `c${id}`, name, params: JSON.parse(rest.join(" ") || "{}") });
  }
  if (images) return out({ id, event: "done", text: images.map((x) => `${x.mime_type} ${x.data_base64.length}`).join(), rewritten: true });
  if (text.startsWith("rewrite")) return out({ id, event: "delta", text: "下書き" }), out({ id, event: "done", text: "清書", rewritten: true });
  out({ id, event: "delta", text: "はい、" });
  out({ id, event: "delta", text: `「${text}」` });
  out({ id, event: "done", text: `はい、「${text}」`, rewritten: false, session });
};
const rl = createInterface({ input: process.stdin });
rl.on("line", (l) => {
  const m = JSON.parse(l);
  if (m.op === "watch") return out({ event: "spoken", chat: null, last: 9, items: [{ seq: 9, id: `n${m.chats.length}`, text: "おはよう" }], odd: [{ seq: 9, id: "n", type: "card", at: 1, shape: {} }] });
  if (m.op === "commands") return Object.keys(m.commands).length ? out({ event: "registered", ok: !JSON.stringify(m.commands).includes("REJECT") }) : undefined;
  if (m.op === "measure") return out({ id: m.id, event: "measured", bytes: 300 + JSON.stringify(m.commands).length, limit: LIMIT });
  if (m.op === "answer") return calls.get(m.call)?.(m);
  if (m.op === "file") return out({ id: m.id, event: "file", ...(m.path.endsWith(".sh") ? { data: "" } : { error: "HTTP 404" }) });
  if (m.op === "image") return out({ id: m.id, event: "image", ...(m.path.endsWith(".png") ? { url: "data:image/png;base64,AA==" } : { error: "HTTP 404" }) });
  if (m.op === "cancel") {
    const i = held.findIndex((h) => h.id === m.id);
    if (i >= 0) held.splice(i, 1), out({ id: m.id, event: "error", sent: "no", error: "待つのをやめました" });
    return;
  }
  if (awake) return go(m);
  held.push(m);
  out({ id: m.id, event: "waiting" });
});
rl.on("close", () => process.exit(0));
process.on("SIGUSR1", () => {
  awake = true;
  out({ event: "state", state: "connected", muse: "テスト" });
  for (const h of held.splice(0)) go(h);
});
