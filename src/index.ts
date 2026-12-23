import { type KarakuriPlugin, SETTINGS_PAGE_ID } from "@karakuri/plugin-sdk";
import { MuseApp } from "./app.js";
import { settingsPage } from "./pages.js";

let app: MuseApp | undefined;
let unsubscribe: (() => void) | undefined;

const plugin: KarakuriPlugin = {
  setup(ctx) {
    app = new MuseApp({
      kv: ctx.storage.kv,
      secrets: ctx.secrets,
      stateDir: ctx.storage.resolvePath("gadget"),
      logger: ctx.logger,
      onChange: () => ctx.pageChanged(SETTINGS_PAGE_ID),
    });
    ctx.registerPage(SETTINGS_PAGE_ID, settingsPage(() => app));
  },

  async start(rt) {
    const a = app;
    if (!a) return;
    unsubscribe = rt.events.subscribe((e) => a.onEvent(e));
    await a.start(rt.bots, rt.tools);
  },

  stop() {
    unsubscribe?.();
    unsubscribe = undefined;
    app?.stop();
    app = undefined;
  },
};

export default plugin;
