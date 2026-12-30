// Muse との接続。公式 SDK を動かす子プロセス（py/bridge.py）を持ち、1 行 1 JSON でやりとりする。
// SDK の都合を知っているのは、このファイルと py/ だけ。
import { type ChildProcess, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { Logger } from "@karakuri/plugin-sdk";
import type { MuseImage } from "./images.js";
import type { OddItem } from "./odd.js";
import type { Mine, SpokenBatch, SpokenItem } from "./spoken.js";
import type { CommandResult, Commands, ToolLink } from "./tools.js";

export type MuseState = "stopped" | "starting" | "unpaired" | "connecting" | "asleep" | "connected" | "error";

export interface MuseStatus {
  state: MuseState;
  /** つながっている Muse の名前 */
  muse?: string;
  error?: string;
}

/** no：送っていない／unknown：届いたか分からない／yes：届いた */
export type Sent = "no" | "unknown" | "yes";

export class MuseError extends Error {
  constructor(
    readonly sent: Sent,
    message: string,
  ) {
    super(message);
  }
}

export interface ChatRequest {
  /** サイドチャットの UUID。null ならメインチャット */
  chat: string | null;
  text: string;
  images?: MuseImage[];
  /** Muse が起きるのを待つ長さ（秒） */
  holdSeconds: number;
  signal?: AbortSignal;
  onWaiting?(): void;
  /** Muse が受け付けた */
  onAck?(): void;
  onDelta?(text: string): void;
}

export interface MuseTransport {
  chat(req: ChatRequest): Promise<{ text: string; rewritten: boolean }>;
  status(): MuseStatus;
}

const IMAGE_WAIT_MS = 60_000;
/** 動画は大きい。途中で止まったものは、橋が先に見切る */
const FILE_WAIT_MS = 10 * 60_000;
const MEASURE_WAIT_MS = 15_000;
/** 登録の上限（256 KB）より十分大きいものは、送らずに断る */
const MAX_COMMANDS_LINE = 512 * 1024;
const REGISTER_LIMIT = 256 * 1024;

interface Job extends ChatRequest {
  sent: Sent;
  waiting: boolean;
  resolve(r: { text: string; rewritten: boolean }): void;
  reject(e: Error): void;
}

export interface ConnectionOptions {
  command: string;
  args: string[];
  env: Record<string, string>;
  logger: Logger;
  onChange?(status: MuseStatus, waiting: number): void;
  /** Muse が自分から言ったこと（見たことのあるものも混ざる） */
  onSpoken?(b: SpokenBatch): void;
  /** karakuri から送って Muse が受け付けた発言の番号と、返事として流せた発言の番号 */
  onMine?(m: Mine): void;
  /** Muse がコマンドを呼んだ */
  onCommand?(name: string, params: Record<string, unknown>): Promise<CommandResult>;
  /** コマンドの登録を、Muse が受け付けたか */
  onRegistered?(ok: boolean): void;
  /** 落ちたときに起動し直すまで。既定は 5 秒から 5 分まで延ばす */
  retryMs?: [number, number];
}

export class MuseConnection implements MuseTransport, ToolLink {
  private child: ChildProcess | undefined;
  private jobs = new Map<number, Job>();
  private images = new Map<number, (url: string | undefined) => void>();
  private seq = 0;
  private current: MuseStatus = { state: "stopped" };
  private failures = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private watched: (string | null)[] = [];
  private sizes = new Map<number, (r: { bytes: number; limit: number } | undefined) => void>();
  private commands: Commands = {};

  constructor(private readonly o: ConnectionOptions) {}

  status(): MuseStatus {
    return this.current;
  }

  /** 起きるのを待っている発言の数 */
  waiting(): number {
    return [...this.jobs.values()].filter((j) => j.waiting).length;
  }

  /** つながるのは待たない */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.launch();
  }

  /** 標準入力を閉じるだけにし、子は自分で片付けて終わる（SDK がトークンを交換している途中で殺さないため） */
  stop(): void {
    this.running = false;
    clearTimeout(this.timer);
    const c = this.child;
    this.child = undefined;
    c?.stdin?.end();
    c?.unref();
    this.failAll("プラグインが止まりました");
    this.set({ state: "stopped" });
  }

  chat(req: ChatRequest): Promise<{ text: string; rewritten: boolean }> {
    return new Promise((resolve, reject) => {
      if (req.signal?.aborted) return reject(new MuseError("no", "待つのをやめました"));
      if (this.current.state === "unpaired") return reject(new MuseError("no", "Muse とまだペアリングしていません。設定の「Muse」に手順があります"));
      if (!this.child || this.current.state === "error") return reject(new MuseError("no", `Muse との接続が動いていません${this.current.error ? `（${this.current.error}）` : ""}`));
      const id = ++this.seq;
      const cancel = () => this.write({ id, op: "cancel" });
      const end = () => {
        req.signal?.removeEventListener("abort", cancel);
        this.jobs.delete(id);
        this.changed();
      };
      this.jobs.set(id, {
        ...req,
        sent: "no",
        waiting: false,
        resolve: (r) => (end(), resolve(r)),
        reject: (e) => (end(), reject(e)),
      });
      req.signal?.addEventListener("abort", cancel, { once: true });
      this.write({ id, op: "chat", session: req.chat, text: req.text, ...(req.images ? { images: req.images.map((x) => ({ mime_type: x.mimeType, data_base64: x.data })) } : {}), hold_s: req.holdSeconds });
    });
  }

  /** Muse が自分から言うのを見張るチャット。もう一度呼ぶと、履歴を見直す */
  watch(chats: (string | null)[]): void {
    this.watched = chats;
    this.write({ op: "watch", chats });
  }

  /** Muse の中の画像を data: の URL で返す。取れなければ undefined */
  image(path: string): Promise<string | undefined> {
    return this.fetch("image", path);
  }

  /** Muse の中のファイルを base64 で返す。取れなければ undefined */
  file(path: string): Promise<string | undefined> {
    return this.fetch("file", path);
  }

  private fetch(op: "image" | "file", path: string): Promise<string | undefined> {
    if (!this.child || !path) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const id = ++this.seq;
      const end = (url?: string) => {
        clearTimeout(timer);
        this.images.delete(id);
        resolve(url);
      };
      const timer = setTimeout(end, op === "file" ? FILE_WAIT_MS : IMAGE_WAIT_MS);
      this.images.set(id, end);
      this.write({ id, op, path });
    });
  }

  measure(commands: Commands): Promise<{ bytes: number; limit: number } | undefined> {
    const bytes = Buffer.byteLength(JSON.stringify(commands));
    if (bytes > MAX_COMMANDS_LINE) return Promise.resolve({ bytes, limit: REGISTER_LIMIT });
    if (!this.child) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const id = ++this.seq;
      const end = (r?: { bytes: number; limit: number }) => {
        clearTimeout(timer);
        this.sizes.delete(id);
        resolve(r);
      };
      const timer = setTimeout(end, MEASURE_WAIT_MS);
      this.sizes.set(id, end);
      this.write({ id, op: "measure", commands });
    });
  }

  register(commands: Commands): void {
    this.commands = commands;
    this.write({ op: "commands", commands });
  }

  private async answer(call: string, name: string, params: Record<string, unknown>): Promise<void> {
    const r: CommandResult = (await this.o.onCommand?.(name, params).catch(() => undefined)) ?? { ok: false, error: "karakuri could not handle this" };
    this.write({ op: "answer", call, ...r });
  }

  private write(m: unknown): void {
    this.child?.stdin?.write(`${JSON.stringify(m)}\n`);
  }

  private launch(): void {
    this.set({ state: "starting" });
    const child = spawn(this.o.command, this.o.args, { env: this.o.env, stdio: ["pipe", "pipe", "pipe"] });
    this.child = child;
    this.register(this.commands); // 橋は、これを受け取ってからつなぐ
    if (this.watched.length) this.watch(this.watched);
    let ended = false;
    const gone = (why: string) => {
      if (ended) return;
      ended = true;
      if (this.child !== child) return;
      this.child = undefined;
      this.failAll("Muse との接続が落ちました");
      if (!this.running) return;
      const [min, max] = this.o.retryMs ?? [5_000, 300_000];
      const wait = Math.min(max, min * 2 ** this.failures++);
      this.o.logger.warn("muse bridge ended", { why, retryMs: wait });
      this.set({ state: "error", error: this.current.state === "error" && this.current.error ? this.current.error : why });
      this.timer = setTimeout(() => this.launch(), wait);
    };
    child.on("error", (e: NodeJS.ErrnoException) => gone(e.code === "ENOENT" ? `${this.o.command} が見つかりません` : e.message));
    child.on("exit", (code, signal) => gone(`終了コード ${code ?? signal}`));
    child.stdin!.on("error", () => {});
    createInterface({ input: child.stdout! }).on("line", (l) => this.child === child && this.receive(l));
    // 本文とトークンは、子が標準エラーに書かない
    createInterface({ input: child.stderr! }).on("line", (l) => this.o.logger.debug("bridge", { line: l.slice(0, 500) }));
  }

  private receive(line: string): void {
    let m: { id?: number; event?: string; state?: MuseState; muse?: string; error?: string; text?: string; sent?: Sent; rewritten?: boolean; chat?: string | null; items?: SpokenItem[]; odd?: OddItem[]; live?: OddItem[]; users?: SpokenBatch["users"]; url?: string; last?: number; call?: string; name?: string; params?: Record<string, unknown>; ok?: boolean; bytes?: number; limit?: number; data?: string; ids?: unknown; streamed?: unknown };
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (m.event === "state" && m.state) {
      if (m.state === "connected") this.failures = 0;
      this.set({ state: m.state, ...(m.muse ? { muse: m.muse } : {}), ...(m.error ? { error: m.error } : {}) });
      return;
    }
    if (m.event === "spoken" && Array.isArray(m.items)) return this.o.onSpoken?.({ chat: m.chat ?? null, items: m.items, last: m.last ?? 0, odd: Array.isArray(m.odd) ? m.odd : [], live: Array.isArray(m.live) ? m.live : [], users: Array.isArray(m.users) ? m.users : [] });
    if (m.event === "mine" && Array.isArray(m.ids)) return this.o.onMine?.({ chat: m.chat ?? null, ids: strings(m.ids), streamed: strings(m.streamed) });
    if (m.event === "command" && m.call && m.name) return void this.answer(m.call, m.name, m.params ?? {});
    if (m.event === "registered") return this.o.onRegistered?.(m.ok === true);
    if (m.event === "measured" && m.id !== undefined) return this.sizes.get(m.id)?.(m.bytes === undefined || m.limit === undefined ? undefined : { bytes: m.bytes, limit: m.limit });
    if (m.event === "image" && m.id !== undefined) {
      if (!m.url) this.o.logger.warn("muse image not loaded", { reason: m.error });
      return this.images.get(m.id)?.(m.url);
    }
    if (m.event === "file" && m.id !== undefined) {
      if (m.data === undefined) this.o.logger.warn("muse file not loaded", { reason: m.error });
      return this.images.get(m.id)?.(m.data);
    }
    const job = m.id === undefined ? undefined : this.jobs.get(m.id);
    if (!job) return;
    if (m.event === "waiting") {
      job.waiting = true;
      job.onWaiting?.();
      this.changed();
    } else if (m.event === "sending") {
      job.sent = "unknown";
      job.waiting = false;
      this.changed();
    } else if (m.event === "ack") {
      job.sent = "yes";
      job.onAck?.();
    } else if (m.event === "delta") job.onDelta?.(m.text ?? "");
    else if (m.event === "done") job.resolve({ text: m.text ?? "", rewritten: m.rewritten === true });
    else if (m.event === "error") job.reject(new MuseError(m.sent ?? job.sent, m.error ?? "失敗しました"));
  }

  private failAll(why: string): void {
    for (const end of [...this.images.values()]) end(undefined);
    for (const end of [...this.sizes.values()]) end(undefined);
    for (const j of [...this.jobs.values()]) j.reject(new MuseError(j.sent, why));
  }

  private set(s: MuseStatus): void {
    this.current = s;
    this.changed();
  }

  private changed(): void {
    this.o.onChange?.(this.current, this.waiting());
  }
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
