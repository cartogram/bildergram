// ============================================================
// Monitoring (feat/sentry) — Sentry for the hub
// - Each Kindle check-in is a heartbeat for that Kindle's cron monitor
//   (kindle-matt, kindle-fiona …): when one goes quiet for longer than
//   its interval plus a margin, Sentry raises it.
// - New warning lines in the uploaded log tail ("Wi-Fi not connecting",
//   "check-in failed", …) become Sentry events, tagged by Kindle and
//   grouped by the line with its numbers taken out.
// - The Worker's own errors are captured by withSentry (worker.ts).
// Everything is off without the SENTRY_DSN secret.
// ============================================================

import * as Sentry from "@sentry/cloudflare";
import type { AppEnv } from "./types";

/** withSentry's options: off without a DSN; no tracing; request headers (device and admin tokens) never sent. */
export const sentryOptions = (env: AppEnv) => ({
  dsn: env.SENTRY_DSN,
  enabled: Boolean(env.SENTRY_DSN),
  environment: "production",
  tracesSampleRate: 0,
  // Messages (the Kindle log warnings) carry no stack trace, so their title is the message itself.
  attachStacktrace: false,
  // Personal data stays off (the SDK's default); request headers are dropped below as well.
  beforeSend(event: Sentry.ErrorEvent) {
    if (event.request) {
      delete event.request.headers;
      delete event.request.cookies;
    }
    return event;
  },
});

/** The monitor slug for a device id ("kindle_01" → "kindle-01"). */
const monitorSlug = (device: string) => device.replace(/_/g, "-");

/**
 * A check-in from `device`: the heartbeat of its cron monitor. The monitor
 * expects one every `checkinMinutes`, and tolerates one late or missed
 * (the margin) before raising.
 */
export function kindleHeartbeat(env: AppEnv, device: string, checkinMinutes: number): void {
  if (!env.SENTRY_DSN) return;
  Sentry.captureCheckIn(
    { monitorSlug: monitorSlug(device), status: "ok" },
    {
      schedule: { type: "interval", value: checkinMinutes, unit: "minute" },
      checkinMargin: checkinMinutes,
      maxRuntime: 5,
      failureIssueThreshold: 1,
      recoveryThreshold: 1,
    },
  );
}

/** New warning lines in `log` that `previousLog` didn't have, at most 10, each with its message (no timestamp). */
export function freshWarnings(previousLog: string | undefined, log: string): { line: string; message: string }[] {
  const seen = new Set((previousLog ?? "").split("\n"));
  return log
    .split("\n")
    .filter((l) => l.trim() && !seen.has(l) && WARNING.test(l))
    .slice(-10)
    .map((line) => ({ line, message: line.replace(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\s+/, "") }));
}

/** Log lines worth an event (the rest of the log is routine). */
const WARNING = /failed|not connecting|exhausted|unexpected reply|did not connect|error/i;

/**
 * New warning lines in `device`'s log tail since the previous check-in
 * (the tail overlaps the previous one; lines already seen are skipped),
 * each as a Sentry warning: the message without its timestamp, grouped
 * with its numbers replaced, at most 10 per check-in.
 */
export function reportDeviceLog(env: AppEnv, device: string, previousLog: string | undefined, log: string): void {
  if (!env.SENTRY_DSN) return;
  for (const { line, message } of freshWarnings(previousLog, log)) {
    Sentry.withScope((scope) => {
      scope.setLevel("warning");
      scope.setTag("device", device);
      scope.setTag("source", "kindle-log");
      scope.setFingerprint(["kindle-log", device, message.replace(/\d+/g, "N")]);
      scope.setExtra("line", line);
      // The culprit and title name the Kindle and the line, not the SDK frame that sent it.
      scope.setTransactionName(`kindle-log ${device}`);
      Sentry.captureMessage(`${device}: ${message}`);
    });
  }
}
