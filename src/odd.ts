// 対応していない型の控え。後から対応するときに、どの型が来ていたかを振り返るためのもの。中身は入れない
import type { PluginKv } from "@karakuri/plugin-sdk";

export interface OddItem {
  /** 受信にだけ流れたものは 0 */
  seq: number;
  /** Muse の発言の ID。履歴から取り直すときに使う */
  id: string;
  type: string;
  at: number | null;
  /** 項目名と値の種類だけ */
  shape: unknown;
  /** 届いたままのデータ。会話に出すのに使うだけで、控えには残さない */
  data?: unknown;
  /** 受信にだけ流れたものが指す、Muse の発言の ID */
  message?: string | null;
}
export interface OddLog {
  /** 型ごとの、これまでの件数と最後に来た時刻 */
  types: Record<string, { count: number; at: number }>;
  /** 新しい順 */
  items: (OddItem & { chat: string | null })[];
}

const KEY = "odd";
const MAX_ITEMS = 200;
/** よく来る型だけで埋まらないようにする */
const MAX_PER_TYPE = 30;
const MAX_TYPES = 50;

export async function readOdd(kv: PluginKv): Promise<OddLog> {
  return (await kv.get<OddLog>(KEY)) ?? { types: {}, items: [] };
}

export async function keepOdd(kv: PluginKv, chat: string | null, found: OddItem[]): Promise<boolean> {
  if (!found.length) return false;
  const log = await readOdd(kv);
  const fresh = found.filter((f) => !log.items.some((i) => i.chat === chat && i.seq === f.seq && i.id === f.id));
  if (!fresh.length) return false;
  const types = new Map(Object.entries(log.types));
  for (const f of fresh) {
    const at = f.at ?? Date.now();
    const old = types.get(f.type);
    types.set(f.type, { count: (old?.count ?? 0) + 1, at: Math.max(old?.at ?? 0, at) });
  }
  const seen = new Map<string, number>();
  const items = [...fresh.map(({ data: _, message: _m, ...f }) => ({ ...f, chat })).sort((a, b) => b.seq - a.seq), ...log.items].filter((i) => {
    const n = (seen.get(i.type) ?? 0) + 1;
    seen.set(i.type, n);
    return n <= MAX_PER_TYPE;
  });
  const kept = [...types].sort((a, b) => b[1].at - a[1].at).slice(0, MAX_TYPES);
  await kv.set(KEY, { types: Object.fromEntries(kept), items: items.slice(0, MAX_ITEMS) } satisfies OddLog);
  return true;
}
