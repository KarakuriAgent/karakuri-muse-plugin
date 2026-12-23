// py/bridge.py の代わり。本文の最初の語で動きを変える
import { createInterface } from "node:readline";
const out = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
let awake = process.env.ASLEEP !== "1";
const held = [];
let calling;
out({ event: "state", state: "connecting" });
out({ event: "state", state: awake ? "connected" : "asleep", muse: "テスト" });
const go = ({ id, text, session }) => {
  out({ id, event: "sending" });
  if (text.startsWith("crash")) process.exit(3);
  out({ id, event: "ack" });
  if (text.startsWith("command")) return (calling = id), out({ event: "command", call: "c1", name: "karakuri.deliver", params: { contact: "x" } });
  if (text.startsWith("late-crash")) process.exit(3);
  if (text.startsWith("rewrite")) return out({ id, event: "delta", text: "下書き" }), out({ id, event: "done", text: "清書", rewritten: true });
  out({ id, event: "delta", text: "はい、" });
  out({ id, event: "delta", text: `「${text}」` });
  out({ id, event: "done", text: `はい、「${text}」`, rewritten: false, session });
};
const rl = createInterface({ input: process.stdin });
rl.on("line", (l) => {
  const m = JSON.parse(l);
  if (m.call) return out({ id: calling, event: "done", text: JSON.stringify(m), rewritten: false });
  if (m.op === "watch") return out({ event: "spoken", chat: null, last: 9, items: [{ seq: 9, id: `n${m.chats.length}`, text: "おはよう" }] });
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
