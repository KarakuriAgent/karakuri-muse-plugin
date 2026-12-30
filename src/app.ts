// 接続・サーバー・発言の確認をまとめて持つ
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import type { Server } from "node:http";
import { fileURLToPath } from "node:url";
import type { Logger, PluginBotsFacade, PluginBotSummary, PluginKv, PluginSecrets, PluginToolsFacade, ServerEvent } from "@karakuri/plugin-sdk";
import { Chats, type MuseChat } from "./chats.js";
import { type Config, DEFAULTS, findUv } from "./config.js";
import { MuseConnection, type MuseStatus } from "./connection.js";
import { OwnerGate } from "./gate.js";
import { type OddLog, readOdd } from "./odd.js";
import { createMuseServer } from "./server.js";
import { Spoken } from "./spoken.js";
import { type Commands, MuseTools } from "./tools.js";
import { runCommand, SleepCommand } from "./sleep-command.js";

const script = (name: string) => fileURLToPath(new URL(`../py/${name}`, import.meta.url));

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
  private spoken: Spoken | undefined;
  private bots: PluginBotsFacade | undefined;
  private commands: Commands = {};
  private readonly chats: Chats;
  private toolset: MuseTools | undefined;
  /** 返事を待っている Bot（発言ごと） */
  private readonly talking = new Set<{ botId: string }>();

  constructor(private readonly d: AppDeps) {
    this.chats = new Chats(d.kv);
  }

  async start(bots: PluginBotsFacade, tools: PluginToolsFacade): Promise<void> {
    this.bots = bots;
    this.config = { ...DEFAULTS, ...(await this.d.kv.get<Partial<Config>>("config")) };
    this.key = (await this.d.secrets.get("api-key")) ?? "";
    if (!this.key) await this.d.secrets.set("api-key", (this.key = randomBytes(24).toString("base64url")));
    mkdirSync(this.d.stateDir, { recursive: true, mode: 0o700 });
    await this.chats.load();
    this.spoken = new Spoken({
      kv: this.d.kv,
      logger: this.d.logger,
      botId: (chat) => this.chats.byChat(chat)?.botId,
      bots,
      image: async (path) => this.connection?.image(path),
      file: async (path) => this.connection?.file(path),
      retry: () => this.watch(),
      onChange: () => this.d.onChange(),
    });
    this.toolset = new MuseTools({
      kv: this.d.kv,
      tools,
      link: {
        measure: async (c) => this.connection?.measure(c),
        register: (c) => {
          this.commands = c;
          this.connection?.register(c);
        },
      },
      talking: () => [...this.talking].map((t) => t.botId),
      logger: this.d.logger,
      onChange: () => this.d.onChange(),
    });
    this.open();
    await this.toolset.start();
  }

  tools(): MuseTools | undefined {
    return this.toolset;
  }

  async botList(): Promise<PluginBotSummary[]> {
    return (await this.bots?.list().catch(() => undefined)) ?? [];
  }

  odd(): Promise<OddLog> {
    return readOdd(this.d.kv);
  }

  /** Muse が自分から言うのを見張る。もう一度呼ぶと見直す */
  private watch(): void {
    this.connection?.watch(this.chats.list().map((c) => c.chat));
  }

  async addChat(name: string): Promise<MuseChat> {
    const c = await this.chats.add(name);
    this.watch();
    return c;
  }

  async removeChat(id: string): Promise<void> {
    const c = this.chats.find(id);
    if (!c?.chat) return; // メインチャットは消せない
    await this.chats.remove(id);
    this.watch();
    await this.spoken?.forget(c.chat);
  }

  stop(): void {
    this.toolset?.stop();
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
    // コマンドを変えただけなら、つなぎ直さない（待っている発言を落とさないため）
    if (old.port === config.port && old.uv === config.uv) return;
    this.close();
    this.open();
  }

  onEvent(e: ServerEvent): void {
    this.gate.onEvent(e);
  }

  view(): { config: Config; key: string; status: MuseStatus; waiting: number; serverError?: string; postProblem?: string; chats: readonly MuseChat[]; pairCommand: string } {
    const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
    return {
      config: this.config,
      key: this.key,
      status: this.connection?.status() ?? { state: "stopped" },
      waiting: this.connection?.waiting() ?? 0,
      ...(this.serverError ? { serverError: this.serverError } : {}),
      ...(this.spoken?.problem() ? { postProblem: this.spoken.problem()! } : {}),
      chats: this.chats.list(),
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
      env: { ...Object.fromEntries(pass), MUSEGADGET_STATE_DIR: this.d.stateDir },
      logger,
      onCommand: async (name, params) => this.toolset?.run(name, params) ?? { ok: false, error: "karakuri is starting" },
      onRegistered: (ok) => this.toolset?.onRegistered(ok),
      onSpoken: (b) => void this.spoken?.receive(b),
      onMine: (m) => void this.spoken?.mine(m),
      onChange: (s, waiting) => {
        sleep.update(s.state, waiting);
        this.d.onChange();
      },
    });
    this.connection = connection;
    connection.register(this.commands);
    connection.start();
    this.watch();

    this.serverError = undefined;
    const server = createMuseServer({
      key: this.key,
      gate: this.gate,
      sent: async (chat, c) => this.spoken?.sent(chat, { text: c.text, botId: c.agentId, messageId: c.messageId }),
      muse: connection,
      chats: {
        list: () => this.chats.list(),
        find: (model) => this.chats.find(model),
        talking: (botId) => {
          const t = { botId };
          this.talking.add(t);
          return () => void this.talking.delete(t);
        },
        used: async (id, botId) => {
          await this.chats.used(id, botId);
          this.watch(); // 新しいサイドチャットは、最初に話した後に見張れるようになる
        },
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
