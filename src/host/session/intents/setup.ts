// Setup intents: onboarding actions and restarting Pi.

import { done, fail, type HandlerTable } from "./context";

export const setupHandlers = {
  "onboarding.action": async (ctx, intent) => {
    switch (intent.action) {
      case "retryDetect":
        return ctx.retryDetect();
      case "pickPiPath":
        // The VS Code layer saves the choice to `piAtelier.pi.path` and invalidates the launcher; look again.
        return (await ctx.deps.actions.pickPiPath()) ? ctx.retryDetect() : done();
      case "openInstallGuide":
        await ctx.deps.actions.openInstallGuide();
        return done();
      case "manageTrust":
        await ctx.deps.actions.manageTrust();
        return done();
      case "openModelSettings":
        await ctx.deps.actions.openSettings("models");
        return done();
      case "dismiss":
      case "retryConnect":
        return ctx.dismissOnboarding();
      case "detectServers": {
        // The model services scan and show the results in the Models tab of the settings view.
        const actions = ctx.deps.actions;
        if (!actions.detectModelServers) {
          await actions.openSettings("models");
          return done();
        }
        ctx.noteDetectedServers(await actions.detectModelServers());
        return done();
      }
    }
  },

  "process.restart": (ctx) => ctx.restart(),

  // Answered by the VS Code layer (WebviewLink's `localIntent`), which writes the setting. Reaching the
  // session means the caller skipped that layer.
  "pref.set": () => fail("invalid", "pref.set is answered by the VS Code layer, not by the chat session"),
} satisfies Partial<HandlerTable>;
