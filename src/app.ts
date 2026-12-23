// 接続・サーバー・発言の確認をまとめて持つ
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import type { Server } from "node:http";
import { fileURLToPath } from "node:url";
import type { Logger, PluginBotsFacade, PluginBotSummary, PluginKv, PluginSecrets, ServerEvent } from "@karakuri/plugin-sdk";
import { type Config, DEFAULTS, findUv } from "./config.js";
import { MuseConnection, MuseError, type MuseStatus } from "./connection.js";
import { OwnerGate } from "./gate.js";
import { type Relay, RelayDesk } from "./network.js";
import { createMuseServer } from "./server.js";
import { Spoken } from "./spoken.js";
import { runCommand, SleepCommand } from "./sleep-command.js";

const script = (name: string) => fileURLToPath(new URL(`../py/${name}`, import.meta.url));
/** 見張るサイドチャットの数。使わなくなった会話の分まで見張らない */
const WATCH_SIDE = 3;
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
  private spoken: Spoken | undefined;
  private bots: PluginBotsFacade | undefined;
  /** 会話がどの Bot のものか */
  private owners = new Map<string, string>();

  constructor(private readonly d: AppDeps) {}

  async start(bots: PluginBotsFacade): Promise<void> {
    this.bots = bots;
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
    this.spoken = new Spoken({
      kv: this.d.kv,
      logger: this.d.logger,
      mainChat: () => this.config.mainChat,
      botId: () => this.config.postTo,
      post: (i) => bots.post(i),
      retry: () => void this.watch(),
      onChange: () => this.d.onChange(),
    });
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

  async botList(): Promise<PluginBotSummary[]> {
    return (await this.bots?.list().catch(() => undefined)) ?? [];
  }

  /** Muse が自分から言うのを見張る。出す先の Bot がなければ見張らない */
  private async watch(): Promise<void> {
    const side = this.config.postTo ? (await this.d.kv.list("chat:")).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, WATCH_SIDE) : [];
    this.connection?.watch(this.config.postTo ? [null, ...side.map((e) => e.value as string)] : []);
  }

  stop(): void {
    this.spoken?.stop();
    this.close();
  }

  private close(): void {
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
    if (old.mainChat !== config.mainChat) await this.spoken?.quoted();
    if (old.postTo !== config.postTo) await this.spoken?.forget();
    // コマンドを変えただけなら、つなぎ直さない（待っている発言を落とさないため）
    if (old.port === config.port && old.uv === config.uv && old.network === config.network && !old.postTo === !config.postTo) return this.watch();
    this.close();
    this.open();
  }

  async onEvent(e: ServerEvent): Promise<void> {
    this.gate.onEvent(e);
    if (e.event.type === "run.started" && e.agentId) this.owners.set(e.event.sessionId, e.agentId);
    if (e.event.type === "chat.reset") await this.d.kv.delete(chatKey(e.event.sessionId));
  }

  view(): { config: Config; key: string; status: MuseStatus; waiting: number; serverError?: string; postProblem?: string; pairCommand: string } {
    const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
    return {
      config: this.config,
      key: this.key,
      status: this.connection?.status() ?? { state: "stopped" },
      waiting: this.connection?.waiting() ?? 0,
      ...(this.serverError ? { serverError: this.serverError } : {}),
      ...(this.spoken?.problem ? { postProblem: this.spoken.problem } : {}),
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
    const commands = [...(this.config.network ? ["karakuri.report"] : []), ...(this.config.postTo ? ["karakuri.deliver"] : [])];
    const connection = new MuseConnection({
      command: findUv(this.config.uv),
      args: ["run", "--quiet", "--script", script("bridge.py")],
      env: { ...Object.fromEntries(pass), MUSEGADGET_STATE_DIR: this.d.stateDir, MUSE_COMMANDS: commands.join(",") },
      logger,
      onCommand: (name, params) =>
        name === "karakuri.report" && this.config.network && this.desk
          ? this.desk.report(params)
          : name === "karakuri.deliver" && this.config.postTo && this.spoken
            ? this.spoken.deliver(params)
            : { ok: false, error: "unknown command" },
      onSpoken: (b) => void this.spoken?.receive(b),
      onChange: (s, waiting) => {
        sleep.update(s.state, waiting);
        this.d.onChange();
      },
    });
    this.connection = connection;
    connection.start();
    void this.watch();

    this.serverError = undefined;
    const server = createMuseServer({
      key: this.key,
      gate: this.gate,
      muse: connection,
      chats: {
        get: (id) => this.d.kv.get<string>(chatKey(id)),
        set: async (id, chat) => {
          await this.d.kv.set(chatKey(id), chat);
          await this.watch();
        },
      },
      mainChat: () => this.config.mainChat,
      quote: async (sessionId) => {
        if (!this.spoken || !this.config.postTo || this.owners.get(sessionId) !== this.config.postTo) return undefined;
        const text = await this.spoken.quote();
        return text ? { text, used: () => void this.spoken?.quoted() } : undefined;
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
