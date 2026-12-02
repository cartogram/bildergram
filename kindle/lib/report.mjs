// ============================================================
// kindle/lib/report.mjs — error reports from the renderer (feat/sentry)
// reportError(err, context) sends an exception to Sentry when
// SENTRY_DSN is set (the Vercel functions); without it — the gallery,
// the build, local runs — it does nothing. @sentry/node is loaded only
// then, and the report is flushed before returning, because Vercel may
// freeze the instance as soon as the response is sent.
// ============================================================

let sentry = null;

async function client() {
  if (!process.env.SENTRY_DSN) return null;
  if (!sentry) {
    sentry = await import("@sentry/node");
    sentry.init({
      dsn: process.env.SENTRY_DSN,
      environment: process.env.VERCEL_ENV ?? "development",
      release: process.env.VERCEL_GIT_COMMIT_SHA,
      tracesSampleRate: 0,
      // No request data: the renderer's requests carry the renderer token.
      sendDefaultPii: false,
      defaultIntegrations: false,
    });
  }
  return sentry;
}

/** Report `err` with `context` (tags: which function, screen, device …); never throws. */
export async function reportError(err, context = {}) {
  try {
    const s = await client();
    if (!s) return;
    s.withScope((scope) => {
      for (const [k, v] of Object.entries(context)) if (v != null) scope.setTag(k, String(v));
      s.captureException(err);
    });
    await s.flush(2000);
  } catch (e) {
    console.error("[report] Sentry failed:", e);
  }
}
