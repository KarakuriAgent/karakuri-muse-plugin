import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

export interface NetworkConfig {
  /** Muse ネットワークの取り次ぎを使う */
  network: boolean;
  /** 相手への伝言の先頭で名乗る名前。空なら付けない */
  senderName: string;
  /** 本人の発言以外から始まった実行にも許すか */
  fromSchedule: boolean;
  fromEvents: boolean;
  fromChannels: boolean;
  fromBots: boolean;
}

export interface Config extends NetworkConfig {
  /** モデルの接続先として開くポート（127.0.0.1 だけ） */
  port: number;
  /** uv の場所。空なら探す */
  uv: string;
  /** サイドチャットではなく、Muse のメインチャットで話す */
  mainChat: boolean;
  /** Muse が休んでいるときに実行するコマンド。空なら何もしない */
  sleepCommand: string;
  /** Muse が自分から言ったことを出す Bot の ID。空なら出さない */
  postTo: string;
}

export const DEFAULTS: Config = { port: 18917, uv: "", mainChat: false, sleepCommand: "", postTo: "", network: false, senderName: "", fromSchedule: false, fromEvents: false, fromChannels: false, fromBots: false };

/** 裏で動くサーバーの PATH には、Homebrew などの場所が入っていないことがある */
export function findUv(set: string): string {
  if (set) return set;
  const home = process.env.HOME ?? "";
  const dirs = [...(process.env.PATH ?? "").split(delimiter), "/opt/homebrew/bin", "/usr/local/bin", join(home, ".local/bin"), join(home, ".cargo/bin")];
  return dirs.filter(Boolean).map((d) => join(d, "uv")).find((p) => existsSync(p)) ?? "uv";
}

/** 画面から来た値を確かめる。だめなら理由を返す */
export function parseConfig(v: Record<string, unknown>): Config | string {
  const text = (k: string) => (typeof v[k] === "string" ? (v[k] as string).trim() : "");
  const port = Number(v.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return "ポートは 1024〜65535 の整数にしてください";
  const uv = text("uv");
  if (uv && !existsSync(uv)) return "uv がその場所にありません";
  const sleepCommand = text("sleepCommand");
  if (sleepCommand.length > 2_000) return "コマンドが長すぎます";
  const senderName = text("senderName").replace(/\s+/g, " ");
  if (senderName.length > 40) return "名乗る名前は 40 字までにしてください";
  const on = (k: string) => v[k] === true;
  return { port, uv, mainChat: on("mainChat"), sleepCommand, postTo: text("postTo").slice(0, 200), network: on("network"), senderName, fromSchedule: on("fromSchedule"), fromEvents: on("fromEvents"), fromChannels: on("fromChannels"), fromBots: on("fromBots") };
}
