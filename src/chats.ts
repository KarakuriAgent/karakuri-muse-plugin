// Muse のチャットと、karakuri のモデルの対応。モデル 1 つが、Muse のチャット 1 つにつながる
import { randomBytes, randomUUID } from "node:crypto";
import type { PluginKv } from "@karakuri/plugin-sdk";

export const MAIN_ID = "muse";
/** 橋が一度に見張れる数（メインチャットを含めて 8） */
export const MAX_ADDED = 7;
const KEY = "chats";

export interface MuseChat {
  /** モデルの ID */
  id: string;
  name: string;
  /** サイドチャットの UUID。null ならメインチャット */
  chat: string | null;
  /** このモデルで最後に話した Bot。Muse が自分から言ったことを届ける先 */
  botId?: string;
}

export class Chats {
  private items: MuseChat[] = [{ id: MAIN_ID, name: "メインチャット", chat: null }];

  constructor(private readonly kv: PluginKv) {}

  async load(): Promise<void> {
    const saved = await this.kv.get<MuseChat[]>(KEY);
    if (saved?.length) this.items = saved;
  }

  list(): readonly MuseChat[] {
    return this.items;
  }

  find(id: unknown): MuseChat | undefined {
    return this.items.find((c) => c.id === id);
  }

  byChat(chat: string | null): MuseChat | undefined {
    return this.items.find((c) => c.chat === chat);
  }

  /** Muse 側のサイドチャットは、最初に話したときにできる */
  async add(name: string): Promise<MuseChat> {
    if (this.items.length > MAX_ADDED) throw new Error(`足せる会話は ${MAX_ADDED} 個までです`);
    const c: MuseChat = { id: `${MAIN_ID}-${randomBytes(3).toString("hex")}`, name, chat: randomUUID() };
    await this.save([...this.items, c]);
    return c;
  }

  async remove(id: string): Promise<void> {
    if (id !== MAIN_ID) await this.save(this.items.filter((c) => c.id !== id));
  }

  /** Bot が話した。モデルを替えた Bot には、前のチャットの分を届けない */
  async used(id: string, botId: string): Promise<void> {
    if (this.find(id)?.botId === botId) return;
    await this.save(
      this.items.map((c) => {
        const { botId: old, ...rest } = c;
        return c.id === id ? { ...rest, botId } : old && old !== botId ? c : rest;
      }),
    );
  }

  private async save(items: MuseChat[]): Promise<void> {
    this.items = items;
    await this.kv.set(KEY, items);
  }
}
