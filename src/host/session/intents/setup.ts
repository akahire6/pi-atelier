// Setup intents: onboarding actions and restarting Pi.

import { done, fail, type HandlerTable } from "./context";

export const setupHandlers = {
  "onboarding.action": async (ctx, intent) => {
    switch (intent.action) {
      case "retryDetect":
        return ctx.retryDetect();
      case "openModelSettings":
        await ctx.deps.actions.openSettings("models");
        return done();
      case "dismiss":
      case "retryConnect":
        return ctx.dismissOnboarding();
      default:
        // pickPiPath, openInstallGuide, detectServers, manageTrust need VS Code commands that are not part of
        // HostActions yet.
        return fail("failed", `onboarding action ${intent.action} is not available yet`);
    }
  },

  "process.restart": (ctx) => ctx.restart(),
} satisfies Partial<HandlerTable>;
