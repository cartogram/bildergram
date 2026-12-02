// ============================================================
// Worker Entry Point — Kindle hub (Phase 7)
// The Kindle dashboard checks in here for its screen and the
// screens (rendered by the Vercel function at RENDERER_URL); the
// iPhones post exercise minutes; the admin SPA edits each Kindle's
// screen and the goals, and shows the Design. Everything else is the SPA.
// ============================================================

import * as Sentry from "@sentry/cloudflare";
import { sentryOptions } from "./monitoring";
import type { AppEnv } from "./types";
import { handleDesignAdmin } from "./routes/design";
import { handleFitnessAdmin, handleFitnessPhone, watchFitness } from "./routes/fitness";
import { handleKindleAdmin, handleKindleDevice, watchKindles } from "./routes/kindle";
import { handlePhotoForRenderer, handlePhotosAdmin } from "./routes/photos";

export default Sentry.withSentry((env: Env) => sentryOptions(env as AppEnv), {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;

    if (path.startsWith("/api/kindle/")) {
      return handleKindleDevice(request, env);
    }
    if (path === "/api/admin/kindle" || path.startsWith("/api/admin/kindle/")) {
      return handleKindleAdmin(request, env);
    }
    if (path === "/api/fitness") {
      return handleFitnessPhone(request, env);
    }
    if (path === "/api/admin/fitness") {
      return handleFitnessAdmin(request, env);
    }
    if (path === "/api/admin/photos" || path.startsWith("/api/admin/photos/")) {
      return handlePhotosAdmin(request, env);
    }
    if (path.startsWith("/api/photos/")) {
      return handlePhotoForRenderer(request, env);
    }
    if (path === "/api/admin/design" || path.startsWith("/api/admin/design/")) {
      return handleDesignAdmin(request, env);
    }
    if (path.startsWith("/api/")) {
      return Response.json({ error: "not found" }, { status: 404 });
    }

    // Admin SPA (static assets, single-page-application fallback).
    return env.ASSETS.fetch(request);
  },

  /** Every 15 minutes (wrangler.jsonc): report Kindles and iPhones that have gone quiet (src/monitoring.ts). */
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    await watchKindles(env as AppEnv);
    await watchFitness(env as AppEnv);
  },
} satisfies ExportedHandler<Env>);
