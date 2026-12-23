import { type KarakuriPlugin, SETTINGS_PAGE_ID } from "@karakuri/plugin-sdk";
import { MuseApp } from "./app.js";
import { DEFAULTS } from "./config.js";
import { createToolDriver } from "./network.js";
import { settingsPage } from "./pages.js";

let app: MuseApp | undefined;
let unsubscribe: (() => void) | undefined;
/** Bot の名前。イベントを読む権限で一覧だけを取れる */
let botName = async (id: string) => id;

const plugin: KarakuriPlugin = {
  setup(ctx) {
    app = new MuseApp({
      kv: ctx.storage.kv,
      secrets: ctx.secrets,
      stateDir: ctx.storage.resolvePath("gadget"),
      logger: ctx.logger,
      onChange: () => ctx.pageChanged(SETTINGS_PAGE_ID),
    });
    ctx.registerToolDriver(createToolDriver({ config: () => app?.settings() ?? DEFAULTS, desk: () => app?.relayDesk(), botName: (id) => botName(id) }));
    ctx.registerPage(SETTINGS_PAGE_ID, settingsPage(() => app));
  },

  async start(rt) {
    const a = app;
    if (!a) return;
    botName = async (id) => (await rt.bots.list()).find((b) => b.id === id)?.name ?? id;
    unsubscribe = rt.events.subscribe((e) => a.onEvent(e));
    await a.start(rt.bots);
  },

  stop() {
    unsubscribe?.();
    unsubscribe = undefined;
    app?.stop();
    app = undefined;
  },
};

export default plugin;
