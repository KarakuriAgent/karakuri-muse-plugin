// karakuri の道具を、Muse が呼べるコマンドにする。
// 渡すのは名前・説明・引数の形だけで、実行と権限の確認は karakuri がする。登録が古くても、外した道具は動かない。
import { createHash } from "node:crypto";
import type { Logger, PluginKv, PluginToolOutcome, PluginToolsFacade, PluginToolSummary } from "@karakuri/plugin-sdk";

const KEY = "tools";
const GOOD_KEY = "tools-registered";
const PREFIX = "karakuri.";
/** 後から結果を取りに来るコマンド */
export const RESULT = `${PREFIX}result`;
const MAX_NAME = 64;
const MAX_DESCRIPTION = 4_000;
const MAX_SCHEMA_TEXT = 1_500;
/** 結果も 256 KB に収める（日本語は 1 文字 6 バイトになる） */
const MAX_RESULT = 35_000;
const CALL_WAIT_MS = 20_000;
const RESULT_WAIT_MS = 20_000;
const TIMEOUT_MS = 60_000;
/** 道具の説明や一覧は、後から変わることがある */
const RESYNC_MS = 10 * 60_000;

type Type = "string" | "integer" | "number" | "boolean" | "object" | "array";
export interface Param {
  type: Type;
  description: string;
}
export interface CommandSpec {
  description: string;
  required: Record<string, Param>;
  optional: Record<string, Param>;
  timeout_ms: number;
}
export type Commands = Record<string, CommandSpec>;
export type CommandResult = { ok: true; payload: Record<string, unknown> } | { ok: false; error: string };

export interface ToolLink {
  /** 登録のメッセージ全体の大きさ。測れなければ undefined */
  measure(commands: Commands): Promise<{ bytes: number; limit: number } | undefined>;
  /** 登録し直す。返事の途中なら、終わってから */
  register(commands: Commands): void;
}

export interface Approval {
  /** talking：話している Bot に出し、分からなければ botId ／ fixed：いつも botId */
  mode: "talking" | "fixed";
  botId: string;
}

interface Saved {
  names: string[];
  approval: Approval;
}

const TYPES: readonly string[] = ["string", "integer", "number", "boolean", "object", "array"] satisfies Type[];
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** コマンドの引数 1 つの型。決められなければ undefined */
function typeOf(schema: unknown): Type | undefined {
  if (!isObj(schema)) return undefined;
  const t = (Array.isArray(schema.type) ? schema.type : [schema.type]).find((x) => typeof x === "string" && TYPES.includes(x));
  if (t) return t as Type;
  for (const k of ["anyOf", "oneOf", "allOf"]) {
    const found = Array.isArray(schema[k]) ? (schema[k] as unknown[]).map(typeOf).find(Boolean) : undefined;
    if (found) return found;
  }
  const sample = Array.isArray(schema.enum) ? schema.enum[0] : schema.const;
  if (typeof sample === "string") return "string";
  if (typeof sample === "number") return "number";
  if (typeof sample === "boolean") return "boolean";
  return isObj(schema.properties) ? "object" : schema.items ? "array" : undefined;
}

function param(schema: unknown): Param | undefined {
  const type = typeOf(schema);
  if (!type) return undefined;
  const { description, title: _title, type: _type, ...rest } = schema as Record<string, unknown>;
  // コマンドの仕様で書けるのは型と説明だけ。選べる値や入れ子の形は、説明に書いて伝える
  const more = Object.keys(rest).length ? `Schema: ${cut(JSON.stringify(rest), MAX_SCHEMA_TEXT)}` : "";
  return { type, description: [typeof description === "string" ? cut(description, MAX_SCHEMA_TEXT) : "", more].filter(Boolean).join("\n") };
}

/** 同じ定義の中を指す $ref を、中身に置き換える。自分を指すものや外を指すもの、大きくなりすぎるものは undefined */
function inline(v: unknown, root: Record<string, unknown>, within: readonly string[] = [], left = { n: 5_000 }): unknown {
  if (--left.n < 0) return undefined;
  if (Array.isArray(v)) {
    const xs = v.map((x) => inline(x, root, within, left));
    return xs.includes(undefined) ? undefined : xs;
  }
  if (!isObj(v)) return v;
  const { $ref: ref, ...rest } = v;
  if (typeof ref === "string") {
    if (!ref.startsWith("#/") || within.includes(ref)) return undefined;
    const target = ref.slice(2).split("/").reduce<unknown>((o, k) => (isObj(o) ? o[k.replaceAll("~1", "/").replaceAll("~0", "~")] : undefined), root);
    const body = isObj(target) ? inline(target, root, [...within, ref], left) : undefined;
    const own = inline(rest, root, within, left);
    return isObj(body) && isObj(own) ? { ...body, ...own } : undefined;
  }
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) {
    if (v === root && (k === "$defs" || k === "definitions")) continue;
    if ((out[k] = inline(x, root, within, left)) === undefined) return undefined;
  }
  return out;
}

/** 引数の形を直す。直せなければ理由 */
export function toSpec(t: PluginToolSummary): CommandSpec | string {
  const schema = inline(t.inputSchema, t.inputSchema);
  if (!isObj(schema)) return "引数の形が複雑で、Muse に伝えられません";
  const props = isObj(schema.properties) ? schema.properties : {};
  const need = new Set(Array.isArray(schema.required) ? schema.required : []);
  const spec: CommandSpec = { description: cut(t.description || t.label || t.name, MAX_DESCRIPTION), required: {}, optional: {}, timeout_ms: TIMEOUT_MS };
  for (const [name, s] of Object.entries(props)) {
    const p = param(s);
    if (!p && need.has(name)) return `引数「${name}」の形を、Muse に伝えられません`;
    if (p) (need.has(name) ? spec.required : spec.optional)[name] = p;
  }
  return spec;
}

/** SDK で使える名前（英小文字・数字・_、64 文字まで）にそろえる */
export function commandName(tool: string): string {
  const s = tool.toLowerCase().replace(/[^a-z0-9_]/g, "_");
  const name = PREFIX + (/^[a-z]/.test(s) ? s : `t_${s}`);
  if (name.length <= MAX_NAME) return name;
  return `${name.slice(0, MAX_NAME - 7)}_${createHash("sha256").update(tool).digest("hex").slice(0, 6)}`;
}

const RESULT_SPEC: CommandSpec = {
  description: "Get the result of an earlier karakuri command that answered with status \"pending\" (waiting for the owner's approval, or still running). Returns pending again if it is not finished.",
  required: { call_id: { type: "string", description: "The call_id in the pending answer" } },
  optional: {},
  timeout_ms: TIMEOUT_MS,
};

export interface ToolChoice extends PluginToolSummary {
  command: string;
  on: boolean;
}

/** 選んだ道具を、登録するコマンドに直す。使えなくなったものは入れない */
export function toCommands(list: PluginToolSummary[], names: ReadonlySet<string>): Commands {
  const out: Commands = {};
  for (const t of list) {
    const spec = names.has(t.name) && !blocked(t, list) ? toSpec(t) : "";
    if (typeof spec !== "string") out[commandName(t.name)] = spec;
  }
  return Object.keys(out).length ? { ...out, [RESULT]: RESULT_SPEC } : {};
}

/** 選べない理由 */
export function blocked(t: PluginToolSummary, list: PluginToolSummary[]): string | undefined {
  if (t.unavailable) return t.unavailable;
  const name = commandName(t.name);
  if (name === RESULT || list.some((x) => x.name !== t.name && !x.unavailable && commandName(x.name) === name)) return "Muse に見せる名前が、ほかの道具と同じになります";
  const spec = toSpec(t);
  return typeof spec === "string" ? spec : undefined;
}

/** 文字で届いた数や配列を、道具の求める型に直す。直せなければそのまま渡し、karakuri の確認に任せる */
export function toArgs(params: Record<string, unknown>, spec: CommandSpec): Record<string, unknown> {
  const all = { ...spec.required, ...spec.optional };
  return Object.fromEntries(
    Object.entries(params).map(([k, v]) => {
      const type = Object.hasOwn(all, k) ? all[k]!.type : undefined;
      if (typeof v !== "string" || !type || type === "string") return [k, v];
      try {
        const x: unknown = JSON.parse(v);
        const ok = type === "array" ? Array.isArray(x) : type === "object" ? isObj(x) : type === "boolean" ? typeof x === "boolean" : typeof x === "number";
        return [k, ok ? x : v];
      } catch {
        return [k, v];
      }
    }),
  );
}

function toResult(o: PluginToolOutcome): CommandResult {
  if (o.status === "refused") return { ok: false, error: o.reason };
  if (o.status === "pending") {
    const why = o.reason === "approval" ? "The owner has to approve this in karakuri first. It has not run yet." : "Still running.";
    return { ok: true, payload: { status: "pending", call_id: o.callId, message: `${why} Do not call the same command again. Get the result later with ${RESULT}.` } };
  }
  const text = o.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
  const others = o.content.filter((c) => c.type !== "text").length;
  const body = cut(text, MAX_RESULT) + (text.length > MAX_RESULT ? "\n（長いので、ここまでにしました）" : "") + (others ? `${text ? "\n" : ""}（文字にできない結果が ${others} 件あります）` : "");
  return o.isError ? { ok: false, error: body || "失敗しました" } : { ok: true, payload: { status: "done", result: body } };
}

export interface ToolsDeps {
  kv: PluginKv;
  tools: PluginToolsFacade;
  link: ToolLink;
  /** 今、返事を待っている Bot */
  talking(): string[];
  logger: Logger;
  onChange(): void;
}

export class MuseTools {
  private saved: Saved = { names: [], approval: { mode: "talking", botId: "" } };
  /** 橋に渡した内容 */
  private current: Commands = {};
  /** Muse が受け付けた内容 */
  private good: Commands = {};
  private rejected: string | undefined;
  private size: { bytes: number; limit: number } | undefined;
  private trouble: string | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly d: ToolsDeps) {}

  /** 最後に登録できた内容から始め、今の一覧に合わせ直す */
  async start(): Promise<void> {
    this.saved = { ...this.saved, ...(await this.d.kv.get<Saved>(KEY)) };
    this.good = (await this.d.kv.get<Commands>(GOOD_KEY)) ?? {};
    this.put(this.saved.names.length ? this.good : {});
    this.timer = setInterval(() => void this.sync(), RESYNC_MS);
    this.timer.unref();
    void this.sync();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  approval(): Approval {
    return this.saved.approval;
  }

  async setApproval(approval: Approval): Promise<void> {
    await this.save({ ...this.saved, approval });
  }

  problem(): string | undefined {
    return this.trouble;
  }

  registered(): { bytes: number; limit: number } | undefined {
    return this.size;
  }

  async choices(): Promise<(ToolChoice & { blocked?: string })[]> {
    const list = await this.d.tools.list();
    return list.map((t) => {
      const why = blocked(t, list);
      return { ...t, command: commandName(t.name), on: this.saved.names.includes(t.name), ...(why ? { blocked: why } : {}) };
    });
  }

  /** 選んだのに、今は一覧にないもの */
  missing(list: PluginToolSummary[]): string[] {
    return this.saved.names.filter((n) => !list.some((t) => t.name === n));
  }

  /** 使う道具を変える。上限を超えるなら何も変えず、理由を返す */
  turn(names: string[], on: boolean): Promise<string | undefined> {
    return this.serial(async () => {
      const next = new Set(this.saved.names);
      for (const n of names) on ? next.add(n) : next.delete(n);
      const list = await this.d.tools.list();
      if (on) {
        const bad = list.find((t) => names.includes(t.name) && blocked(t, list));
        if (bad) return `${bad.label ?? bad.name}：${blocked(bad, list)}`;
        const want = await this.d.link.measure(toCommands(list, next));
        if (!want) return "登録サイズを確かめられませんでした。Muse との接続が動いているときに、もう一度試してください";
        if (want.bytes > want.limit) {
          const now = await this.d.link.measure(toCommands(list, new Set(this.saved.names)));
          return `登録サイズの上限を超えるため、オンにできません（${kb(want.bytes)} / ${kb(want.limit)} KB${now ? `。空きは ${kb(Math.max(0, want.limit - now.bytes))} KB、選んだ分は ${kb(want.bytes - now.bytes)} KB` : ""}）`;
        }
      }
      await this.save({ ...this.saved, names: [...next] });
      this.rejected = undefined; // 選び直したら、もう一度試す
      await this.apply(list);
      return undefined;
    });
  }

  sync(): Promise<void> {
    return this.serial(async () => {
      await this.apply(await this.d.tools.list());
    }).catch((e) => this.d.logger.warn("muse tools not synced", { error: String(e) }));
  }

  /** 登録の結果。断られたら、最後に受け付けられた内容に戻す */
  onRegistered(ok: boolean): void {
    void this.serial(async () => {
      if (ok) {
        if (same(this.good, this.current)) return;
        this.good = this.current;
        await this.d.kv.set(GOOD_KEY, this.good);
        return;
      }
      this.rejected = JSON.stringify(this.current);
      this.trouble = "Muse が道具の登録を断ったため、前の内容でつなぎ直します。選んだ道具を減らしてみてください";
      this.d.logger.warn("muse refused the commands", { count: Object.keys(this.current).length });
      // 前の内容でも断られたら、道具なしでつなぐ
      this.put(same(this.good, this.current) ? {} : this.good);
      this.size = await this.d.link.measure(this.current);
      this.d.onChange();
    }).catch((e) => this.d.logger.warn("muse tools not restored", { error: String(e) }));
  }

  async run(command: string, params: Record<string, unknown>): Promise<CommandResult> {
    try {
      if (command === RESULT) return toResult(await this.d.tools.result(String(params.call_id ?? ""), { waitMs: RESULT_WAIT_MS }));
      const list = await this.d.tools.list();
      const t = list.find((x) => this.saved.names.includes(x.name) && commandName(x.name) === command && !blocked(x, list));
      const spec = t && toSpec(t);
      if (!t || !spec || typeof spec === "string") return { ok: false, error: "This command is not available now" };
      const approvalBotId = this.approvalBot();
      return toResult(await this.d.tools.call({ tool: t.name, args: toArgs(params, spec), waitMs: CALL_WAIT_MS, ...(approvalBotId ? { approvalBotId } : {}) }));
    } catch (e) {
      if ((e as { code?: string }).code === "not_found") return { ok: false, error: "No such call_id. karakuri may have restarted; ask the owner before calling the command again" };
      this.d.logger.warn("muse tool call failed", { command, error: String(e) });
      return { ok: false, error: "karakuri could not handle this" };
    }
  }

  /** どの会話から呼ばれたかは届かないので、話している Bot は推測。承認のカードを出す先にだけ使う */
  approvalBot(): string | undefined {
    const { mode, botId } = this.saved.approval;
    const talking = new Set(mode === "talking" ? this.d.talking() : []);
    return (talking.size === 1 ? [...talking][0] : botId) || undefined;
  }

  private async apply(list: PluginToolSummary[]): Promise<void> {
    const want = toCommands(list, new Set(this.saved.names));
    if (JSON.stringify(want) === this.rejected) return;
    const size = await this.d.link.measure(want);
    if (size && size.bytes > size.limit) {
      this.trouble = `道具の説明が長くなり、登録サイズの上限を超えました（${kb(size.bytes)} / ${kb(size.limit)} KB）。前の内容のままつないでいます。選んだ道具を減らしてください`;
    } else {
      this.trouble = undefined;
      this.size = size;
      this.put(want);
    }
    this.d.onChange();
  }

  private put(c: Commands): void {
    this.current = c;
    this.d.link.register(c);
  }

  private async save(s: Saved): Promise<void> {
    await this.d.kv.set(KEY, s);
    this.saved = s;
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const r = this.queue.then(fn);
    this.queue = r.catch(() => {});
    return r;
  }
}

export const kb = (bytes: number): string => String(Math.ceil((bytes / 1024) * 10) / 10);
const same = (a: Commands, b: Commands) => JSON.stringify(a) === JSON.stringify(b);
