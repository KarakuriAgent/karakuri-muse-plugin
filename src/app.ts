// 接続・サーバー・発言の確認をまとめて持つ
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import type { Server } from "node:http";
import { fileURLToPath } from "node:url";
import type { Logger, PluginKv, PluginSecrets, ServerEvent } from "@karakuri/plugin-sdk";
import { type Config, DEFAULTS, findUv } from "./config.js";
import { MuseConnection, MuseError, type MuseStatus } from "./connection.js";
import { OwnerGate } from "./gate.js";
import { type Relay, RelayDesk } from "./network.js";
import { createMuseServer } from "./server.js";
import { runCommand, SleepCommand } from "./sleep-command.js";

const script = (name: string) => fileURLToPath(new URL(`../py/${name}`, import.meta.url));
const chatKey = (sessionId: string) => `chat:${sessionId}`;

export interface AppDeps {
  kv: PluginKv;
  secrets: PluginSecrets;
  /** SDK の状態（ペアリング・トークン）を置くフォルダ */
  stateDir: string;
  logger: Logger;
  onChange(): void;
}

export class MuseApp {
  private config: Config = DEFAULTS;
  private key = "";
  private readonly gate = new OwnerGate();
  private connection: MuseConnection | undefined;
  private server: Server | undefined;
  private serverError: string | undefined;
  private desk: RelayDesk | undefined;

  constructor(private readonly d: AppDeps) {}

  async start(): Promise<void> {
    this.config = { ...DEFAULTS, ...(await this.d.kv.get<Partial<Config>>("config")) };
    this.key = (await this.d.secrets.get("api-key")) ?? "";
    if (!this.key) await this.d.secrets.set("api-key", (this.key = randomBytes(24).toString("base64url")));
    mkdirSync(this.d.stateDir, { recursive: true, mode: 0o700 });
    const desk = new RelayDesk({
      kv: this.d.kv,
      muse: {
        status: () => this.connection?.status() ?? { state: "stopped" },
        chat: (r) => (this.connection ? this.connection.chat(r) : Promise.reject(new MuseError("no", "Muse との接続が動いていません"))),
      },
      logger: this.d.logger,
      onChange: () => this.d.onChange(),
    });
    await desk.load();
    this.desk = desk;
    this.open();
  }

  relayDesk(): RelayDesk | undefined {
    return this.desk;
  }

  settings(): Config {
    return this.config;
  }

  relays(): Relay[] {
    return this.desk?.list() ?? [];
  }

  stop(): void {
    this.server?.close();
    this.server?.closeAllConnections();
    this.server = undefined;
    this.connection?.stop();
    this.connection = undefined;
  }

  async save(config: Config): Promise<void> {
    const old = this.config;
    await this.d.kv.set("config", config);
    this.config = config;
    // コマンドを変えただけなら、つなぎ直さない（待っている発言を落とさないため）
    if (old.port === config.port && old.uv === config.uv && old.network === config.network) return;
    this.stop();
    this.open();
  }

  async onEvent(e: ServerEvent): Promise<void> {
    this.gate.onEvent(e);
    if (e.event.type === "chat.reset") await this.d.kv.delete(chatKey(e.event.sessionId));
  }

  view(): { config: Config; key: string; status: MuseStatus; waiting: number; serverError?: string; pairCommand: string } {
    const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
    return {
      config: this.config,
      key: this.key,
      status: this.connection?.status() ?? { state: "stopped" },
      waiting: this.connection?.waiting() ?? 0,
      ...(this.serverError ? { serverError: this.serverError } : {}),
      pairCommand: `${q(findUv(this.config.uv))} run --script ${q(script("pair.py"))} pair --dir ${q(this.d.stateDir)}`,
    };
  }

  private open(): void {
    const { logger } = this.d;
    const sleep = new SleepCommand(() => {
      if (!this.config.sleepCommand) return;
      logger.info("muse is asleep; running the command");
      runCommand(this.config.sleepCommand, logger);
    });
    const pass = ["HOME", "USER", "PATH", "LANG", "TMPDIR"].flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : []));
    const connection = new MuseConnection({
      command: findUv(this.config.uv),
      args: ["run", "--quiet", "--script", script("bridge.py")],
      env: { ...Object.fromEntries(pass), MUSEGADGET_STATE_DIR: this.d.stateDir, ...(this.config.network ? { MUSE_NETWORK: "1" } : {}) },
      logger,
      onCommand: (name, params) =>
        name === "karakuri.report" && this.config.network && this.desk ? this.desk.report(params) : { ok: false, error: "unknown command" },
      onChange: (s, waiting) => {
        sleep.update(s.state, waiting);
        this.d.onChange();
      },
    });
    this.connection = connection;
    connection.start();

    this.serverError = undefined;
    const server = createMuseServer({
      key: this.key,
      gate: this.gate,
      muse: connection,
      chats: {
        get: (id) => this.d.kv.get<string>(chatKey(id)),
        set: (id, chat) => this.d.kv.set(chatKey(id), chat),
      },
      logger,
    });
    server.on("error", (e: NodeJS.ErrnoException) => {
      this.serverError = e.code === "EADDRINUSE" ? `ポート ${this.config.port} は、ほかのプログラムが使っています` : e.message;
      logger.error("muse server failed", { error: e.message });
      this.d.onChange();
    });
    server.listen(this.config.port, "127.0.0.1");
    this.server = server;
  }
}
