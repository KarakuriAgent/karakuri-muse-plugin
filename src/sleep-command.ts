// 送りたい発言があるのに Muse が休んでいるとき、持ち主が決めたコマンドを 1 回だけ動かす。
// 結果は見ない。送るのは、起きて接続が戻ったとき。
import { spawn } from "node:child_process";
import type { Logger } from "@karakuri/plugin-sdk";
import type { MuseState } from "./connection.js";

const TIMEOUT_MS = 5 * 60_000;

/** シェルで動かす。発言の中身は渡さない。サーバーの環境変数には鍵がありうるので、要るものだけ渡す */
export function runCommand(command: string, logger: Logger, timeoutMs = TIMEOUT_MS): void {
  const env = Object.fromEntries(["HOME", "USER", "LOGNAME", "PATH", "LANG", "TMPDIR", "SHELL"].flatMap((k) => (process.env[k] ? [[k, process.env[k]]] : [])));
  const child = spawn("/bin/sh", ["-c", command], { env, cwd: process.env.HOME, detached: true, stdio: "ignore" });
  const timer = setTimeout(() => {
    logger.warn("sleep command timed out");
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {
      // もう終わっている
    }
  }, timeoutMs);
  timer.unref();
  child.unref();
  child.on("error", (e) => (clearTimeout(timer), logger.warn("sleep command failed", { error: e.message })));
  child.on("exit", (code) => (clearTimeout(timer), logger.info("sleep command ended", { code })));
}

export class SleepCommand {
  private fired = false;

  constructor(private readonly run: () => void) {}

  /** 接続の状態か、待っている発言の数が変わるたびに呼ぶ */
  update(state: MuseState, waiting: number): void {
    if (state === "connected") this.fired = false;
    if (state !== "asleep" || !waiting || this.fired) return;
    this.fired = true;
    this.run();
  }
}
