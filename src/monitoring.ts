// ============================================================
// Monitoring (feat/sentry) — Sentry for the hub
// - Every 15 minutes (the Worker's cron trigger) the hub checks each
//   Kindle's last check-in: one quiet for more than two check-in
//   intervals is reported once (kindle/<device>/silent.json remembers
//   it), and again as "checking in again" when it's back. (Sentry's free
//   plan has one cron monitor, too few for heartbeats per Kindle.)
// - New warning lines in the uploaded log tail ("Wi-Fi not connecting",
//   "check-in failed", …) become Sentry events, tagged by Kindle and
//   grouped by the line with its numbers taken out.
// - An iPhone that has sent no real exercise minutes for 36 hours is
//   reported once (fitness/<person>-stale.json), and again when it is back.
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

/**
 * `device` (`name`) has been quiet since `lastCheckin`: one warning per
 * silence (the caller remembers it has sent one), grouped per Kindle.
 */
export function reportSilent(env: AppEnv, device: string, name: string, lastCheckin: string, minutes: number): void {
  if (!env.SENTRY_DSN) return;
  Sentry.withScope((scope) => {
    scope.setLevel("warning");
    scope.setTag("device", device);
    scope.setTag("source", "kindle-silent");
    scope.setFingerprint(["kindle-silent", device]);
    scope.setTransactionName(`kindle-silent ${device}`);
    scope.setExtra("lastCheckin", lastCheckin);
    Sentry.captureMessage(`${device} (${name}) has not checked in for ${Math.round(minutes / 60)} h`);
  });
}

/**
 * `person`'s iPhone hasn't sent real exercise minutes since `syncedAt`:
 * one warning per silence (fitness/<person>-stale.json remembers it).
 */
export function reportFitnessStale(env: AppEnv, person: string, name: string, syncedAt: string | null): void {
  if (!env.SENTRY_DSN) return;
  const hours = syncedAt ? Math.round((Date.now() - Date.parse(syncedAt)) / 36e5) : null;
  Sentry.withScope((scope) => {
    scope.setLevel("warning");
    scope.setTag("person", person);
    scope.setTag("source", "fitness-stale");
    scope.setFingerprint(["fitness-stale", person]);
    scope.setTransactionName(`fitness-stale ${person}`);
    scope.setExtra("syncedAt", syncedAt);
    Sentry.captureMessage(hours === null ? `${name}'s iPhone has never sent exercise minutes` : `${name}'s iPhone has not sent exercise minutes for ${hours} h`);
  });
}

/** `person`'s iPhone is sending minutes again after a silence that started at `since`. */
export function reportFitnessBack(env: AppEnv, person: string, name: string, since: string | null): void {
  if (!env.SENTRY_DSN) return;
  const hours = since ? Math.round((Date.now() - Date.parse(since)) / 36e5) : null;
  Sentry.withScope((scope) => {
    scope.setLevel("info");
    scope.setTag("person", person);
    scope.setTag("source", "fitness-stale");
    scope.setFingerprint(["fitness-back", person]);
    scope.setTransactionName(`fitness-stale ${person}`);
    Sentry.captureMessage(`${name}'s iPhone is sending exercise minutes again${hours === null ? "" : ` (quiet for ~${hours} h)`}`);
  });
}

/** `device` is checking in again after a silence that started at `since`. */
export function reportBack(env: AppEnv, device: string, name: string, since: string): void {
  if (!env.SENTRY_DSN) return;
  const hours = Math.round((Date.now() - Date.parse(since)) / 36e5);
  Sentry.withScope((scope) => {
    scope.setLevel("info");
    scope.setTag("device", device);
    scope.setTag("source", "kindle-silent");
    scope.setFingerprint(["kindle-back", device]);
    scope.setTransactionName(`kindle-silent ${device}`);
    Sentry.captureMessage(`${device} (${name}) is checking in again (quiet for ~${hours} h)`);
  });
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
