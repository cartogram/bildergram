// ============================================================
// Fitness (Phase 12) — exercise minutes from each person's iPhone,
// shown side by side on Nacht (kindle/lib/modules/fitness.mjs).
//
// Phone endpoint (Authorization: Bearer FITNESS_TOKEN_<PERSON>):
//   POST /api/fitness        body: "YYYY-MM-DD minutes" per line — one per day, or
//                            one per workout (lines for the same day add up)
//                            (a Shortcuts automation; JSON also accepted)
//                            → a short German confirmation, listing any entries
//                            dropped (minutes over 1440 — steps? — bad dates, …)
//
// Admin endpoints (Authorization: Bearer ADMIN_TOKEN):
//   GET  /api/admin/fitness  { people: [{ id, name, goals, totals, tokenSet, syncedAt, days, … }] }
//   PUT  /api/admin/fitness  { goals: { <person>: { day, week, year } } } (minutes)
//
// iPhones only let Health data be read while unlocked; a locked read
// comes back empty or zero. So each day keeps the highest value ever
// received, and a bad read never wipes real minutes.
// ============================================================

import { adminAuthorized, berlinDate, readJson, writeJson } from "../state";
import { reportFitnessBack, reportFitnessStale } from "../monitoring";
import type { AppEnv } from "../types";

export interface Person {
  id: string;
  name: string;
  /** Worker secret holding this person's iPhone token. */
  tokenEnvKey: string;
}

/** Shown in this order, side by side, on every Kindle. */
export const PEOPLE: Person[] = [
  { id: "matt", name: "Matt", tokenEnvKey: "FITNESS_TOKEN_MATT" },
  { id: "fiona", name: "Fiona", tokenEnvKey: "FITNESS_TOKEN_FIONA" },
];

interface FitnessRecord {
  /** Exercise minutes per Berlin date. */
  days: Record<string, number>;
  /** Last post with real minutes (a locked iPhone reads all zeros). */
  syncedAt: string | null;
  /** Last post of any kind, and what came of it (for setting up the Shortcut). */
  receivedAt: string | null;
  lastPayload: string;
  lastResult: string;
  /** The last post's dropped entries, with why (English; absent before they were kept). */
  rejected?: string[];
}

interface Goals {
  day: number;
  week: number;
  year: number;
}

interface FitnessSettings {
  /** Per person; a bare number is a Phase 12 weekly goal. */
  goals: Record<string, Goals | number>;
}

const DEFAULT_GOALS: Goals = { day: 30, week: 150, year: 7800 };
const GOAL_LIMITS: Record<keyof Goals, [number, number]> = { day: [5, 600], week: [10, 3000], year: [100, 100_000] };
/** Over a year, so the year bar can count from January 1. */
const KEEP_DAYS = 400;
const DAY_MS = 86_400_000;
/** How many dropped entries the phone's reply and `lastResult` list. */
const MAX_LISTED = 3;
const recordKey = (id: string) => `fitness/${id}.json`;
const SETTINGS_KEY = "fitness/settings.json";
const EMPTY: FitnessRecord = { days: {}, syncedAt: null, receivedAt: null, lastPayload: "", lastResult: "" };

const shiftDate = (date: string, days: number) => new Date(Date.parse(`${date}T12:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

/** Monday–Sunday dates of the week containing `date`. */
function weekOf(date: string): string[] {
  const weekday = (new Date(`${date}T12:00:00Z`).getUTCDay() + 6) % 7;
  return Array.from({ length: 7 }, (_, i) => shiftDate(date, i - weekday));
}

/** Why an entry in a post was dropped: English for the admin page and the record, German for the phone. */
const REASONS = {
  range: ["over 1440 min — steps?", "über 1440"],
  number: ["not a number of minutes", "keine Minutenzahl"],
  date: ["not a date", "kein gültiges Datum"],
  noDate: ["no date", "kein Datum"],
  noMinutes: ["no minutes", "keine Minuten"],
  old: ["older than the kept days", "zu alt"],
  future: ["after tomorrow", "in der Zukunft"],
} as const;

export interface Rejected {
  /** The line or entry as posted (shortened). */
  entry: string;
  why: keyof typeof REASONS;
}

export const rejectedText = (r: Rejected, lang: "en" | "de" = "en") => `${r.entry} (${REASONS[r.why][lang === "en" ? 0 : 1]})`;

/** A real calendar date as YYYY-MM-DD, or null (2026-02-30 is not one). */
function validDate(date: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const t = Date.parse(`${date}T12:00:00Z`);
  return Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== date ? null : date;
}

/**
 * Days and minutes from a post, and every entry that was dropped and why.
 * Text: one day per line (or `;`), a date as 2026-11-24 or 24.11.2026 (a
 * time after it is ignored) and the minutes, e.g. "2026-11-24 35" or
 * "24.11.2026, 00:00 35 min". JSON: { "days": { "2026-11-24": 35 } }, a
 * bare map, or [{ date, minutes }]. Minutes must be 0–1440 (a bigger
 * number is most likely steps); with `window`, dates outside it are dropped.
 */
export function readMinutes(body: string, window?: { oldest: string; newest: string }): { days: Record<string, number>; rejected: Rejected[] } {
  const days: Record<string, number> = {};
  const rejected: Rejected[] = [];
  const put = (entry: string, rawDate: string, v: unknown) => {
    const reject = (why: Rejected["why"]) => void rejected.push({ entry: entry.trim().replace(/\s+/g, " ").slice(0, 40), why });
    const date = validDate(rawDate);
    if (!date) return reject("date");
    const n = typeof v === "number" ? v : typeof v === "string" ? Number(v.replace(",", ".")) : NaN;
    if (!Number.isFinite(n) || n < 0) return reject("number");
    if (n > 1440) return reject("range");
    if (window && date < window.oldest) return reject("old");
    if (window && date > window.newest) return reject("future");
    // Several lines for one day add up (one per workout, Phase 17); a day's single line is as before.
    days[date] = Math.min(1440, (days[date] ?? 0) + Math.round(n));
  };
  const trimmed = body.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const j = JSON.parse(trimmed) as unknown;
      if (Array.isArray(j)) {
        for (const e of j) {
          if (!e || typeof e !== "object") continue;
          const o = e as Record<string, unknown>;
          const v = o.minutes ?? o.value;
          put(`${String(o.date ?? "")} ${String(v ?? "")}`, String(o.date ?? ""), v);
        }
      } else if (j && typeof j === "object") {
        const map = ((j as Record<string, unknown>).days ?? j) as Record<string, unknown>;
        for (const [d, v] of Object.entries(map)) put(`${d} ${typeof v === "object" ? JSON.stringify(v) : String(v)}`, d, v);
      }
      return { days, rejected };
    } catch {
      // Not JSON after all: read it as text.
    }
  }
  for (const line of trimmed.split(/[\n;]+/)) {
    if (!line.trim()) continue;
    let date: string | null = null;
    let rest = line;
    const iso = line.match(/(\d{4})-(\d{2})-(\d{2})(?:[T ]\d{1,2}:\d{2}(?::\d{2})?\S*)?/);
    const de = line.match(/(\d{1,2})\.(\d{1,2})\.(\d{4})(?:,?\s*\d{1,2}:\d{2}(?::\d{2})?)?/);
    if (iso) {
      date = `${iso[1]}-${iso[2]}-${iso[3]}`;
      rest = line.replace(iso[0], " ");
    } else if (de) {
      date = `${de[3]}-${de[2].padStart(2, "0")}-${de[1].padStart(2, "0")}`;
      rest = line.replace(de[0], " ");
    }
    const num = rest.replace(/\d{1,2}:\d{2}(?::\d{2})?/g, " ").match(/\d+(?:[.,]\d+)?/);
    const entry = line.trim().replace(/\s+/g, " ").slice(0, 40);
    if (!date) rejected.push({ entry, why: "noDate" });
    else if (!num) rejected.push({ entry, why: "noMinutes" });
    else put(line, date, num[0]);
  }
  return { days, rejected };
}

async function readSettings(env: AppEnv): Promise<FitnessSettings> {
  return (await readJson<FitnessSettings>(env, SETTINGS_KEY)) ?? { goals: {} };
}

function goalsOf(settings: FitnessSettings, id: string): Goals {
  const g = settings.goals[id];
  if (typeof g === "number") return { ...DEFAULT_GOALS, week: g, year: g * 52 };
  return { ...DEFAULT_GOALS, ...(g ?? {}) };
}

/** Minutes on `date`, in its week and in its calendar year. */
function totals(days: Record<string, number>, date: string): Goals {
  const week = new Set(weekOf(date));
  let w = 0;
  let y = 0;
  for (const [d, v] of Object.entries(days)) {
    if (week.has(d)) w += v;
    if (d.slice(0, 4) === date.slice(0, 4) && d <= date) y += v;
  }
  return { day: days[date] ?? 0, week: w, year: y };
}

/**
 * The renderer's `fitness` parameter: everyone's minutes for the week
 * around `date`, their year total, goals and last sync (JSON, a few
 * hundred bytes).
 */
export async function fitnessParam(env: AppEnv, date: string): Promise<string> {
  const settings = await readSettings(env);
  const records = await Promise.all(PEOPLE.map((p) => readJson<FitnessRecord>(env, recordKey(p.id))));
  const week = new Set(weekOf(date));
  return JSON.stringify({
    people: PEOPLE.map((p, i) => {
      const r = records[i] ?? EMPTY;
      return {
        name: p.name,
        goals: goalsOf(settings, p.id),
        days: Object.fromEntries(Object.entries(r.days).filter(([d]) => week.has(d))),
        year: totals(r.days, date).year,
        syncedAt: r.syncedAt,
      };
    }),
  });
}

// ------------------------------------------------------------------
// Phone endpoint
// ------------------------------------------------------------------

function personFor(request: Request, env: AppEnv): Person | null {
  const auth = request.headers.get("Authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : (request.headers.get("Access-Token") ?? "");
  if (!token) return null;
  return PEOPLE.find((p) => {
    const expected = (env as unknown as Record<string, unknown>)[p.tokenEnvKey];
    return typeof expected === "string" && expected !== "" && expected === token;
  }) ?? null;
}

const text = (body: string, status = 200) =>
  new Response(`${body}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });

export async function handleFitnessPhone(request: Request, env: AppEnv): Promise<Response> {
  if (request.method !== "POST") {
    console.log(`[fitness] ${request.method} refused (POST only)`);
    return text("POST only", 405);
  }
  const person = personFor(request, env);
  if (!person) {
    // Never log the token itself; just whether one came and in which header.
    const how = request.headers.get("Authorization") ? "Authorization header" : request.headers.get("Access-Token") ? "Access-Token header" : "no token";
    console.log(`[fitness] unauthorized post (${how}, ${request.headers.get("user-agent") ?? "no user agent"})`);
    return text("unauthorized", 401);
  }

  const body = (await request.text()).slice(0, 20_000);
  const today = berlinDate();
  const oldest = shiftDate(today, -KEEP_DAYS);
  const tomorrow = shiftDate(today, 1);
  const read = readMinutes(body, { oldest, newest: tomorrow });
  const parsed = Object.entries(read.days);
  const rejected = read.rejected;

  const record = (await readJson<FitnessRecord>(env, recordKey(person.id))) ?? { ...EMPTY };
  const now = new Date().toISOString();
  for (const [d, v] of parsed) record.days[d] = Math.max(record.days[d] ?? 0, v);
  record.days = Object.fromEntries(Object.entries(record.days).filter(([d]) => d >= oldest).sort(([a], [b]) => a.localeCompare(b)));
  const lastSync = record.syncedAt;
  if (parsed.some(([, v]) => v > 0)) {
    record.syncedAt = now;
    // Back after a silence the cron reported (watchFitness): say so once and forget it.
    if (await readJson<StaleMark>(env, staleKey(person.id))) {
      await env.DISPLAY_ASSETS.delete(staleKey(person.id));
      reportFitnessBack(env, person.id, person.name, lastSync);
    }
  }
  record.receivedAt = now;
  record.lastPayload = body.slice(0, 600);

  const weekTotal = weekOf(today).reduce((sum, d) => sum + (record.days[d] ?? 0), 0);
  // A few dropped entries in the reply and the summary; the admin page gets up to 20.
  const list = (lang: "en" | "de") =>
    rejected.slice(0, MAX_LISTED).map((r) => rejectedText(r, lang)).join(", ") + (rejected.length > MAX_LISTED ? ", …" : "");
  const summary = parsed.length ? `${parsed.length} ${parsed.length === 1 ? "day" : "days"} read` : "no days found in the body";
  record.lastResult = rejected.length ? `${summary}, ${rejected.length} rejected: ${list("en")}` : summary;
  record.rejected = rejected.slice(0, 20).map((r) => rejectedText(r));
  await writeJson(env, recordKey(person.id), record);
  console.log(`[fitness] ${person.id}: ${body.length} bytes, ${record.lastResult}`);

  if (!parsed.length && rejected.length) {
    return text(`Nichts gespeichert, ${rejected.length} verworfen: ${list("de")}. Erwartet: eine Zeile pro Tag mit Minuten (0–1440), z. B. "${today} 35".`, 400);
  }
  if (!parsed.length) {
    return text(`Keine Tage gefunden. Erwartet: eine Zeile pro Tag, z. B. "${today} 35".`, 400);
  }
  const saved = `Gespeichert: ${parsed.length} ${parsed.length === 1 ? "Tag" : "Tage"} · diese Woche ${weekTotal} min`;
  return text(rejected.length ? `${saved} · ${rejected.length} verworfen: ${list("de")}` : saved);
}

/**
 * People whose phone has posted at some point but hasn't sent real minutes
 * (`syncedAt`) for more than `hours` — the Shortcut stopped running, or only
 * runs while the phone is locked. For a cron to report (not wired up yet).
 */
export async function staleFitness(env: AppEnv, hours = 36): Promise<{ id: string; name: string; syncedAt: string | null }[]> {
  const records = await Promise.all(PEOPLE.map((p) => readJson<FitnessRecord>(env, recordKey(p.id))));
  const cutoff = Date.now() - hours * 3_600_000;
  return PEOPLE.flatMap((p, i) => {
    const r = records[i];
    if (!r?.receivedAt) return [];
    if (r.syncedAt && Date.parse(r.syncedAt) >= cutoff) return [];
    return [{ id: p.id, name: p.name, syncedAt: r.syncedAt }];
  });
}

/** Set while a phone's silence has been reported (watchFitness), cleared by its next post with real minutes. */
const staleKey = (id: string) => `fitness/${id}-stale.json`;
interface StaleMark {
  syncedAt: string | null;
  reportedAt: string;
}

/**
 * The cron trigger (every 15 minutes, with watchKindles): a phone that
 * has posted before but sent no real minutes for 36 hours is reported to
 * Sentry, once per silence.
 */
export async function watchFitness(env: AppEnv): Promise<void> {
  for (const p of await staleFitness(env)) {
    if (await readJson<StaleMark>(env, staleKey(p.id))) continue;
    await writeJson(env, staleKey(p.id), { syncedAt: p.syncedAt, reportedAt: new Date().toISOString() } satisfies StaleMark);
    reportFitnessStale(env, p.id, p.name, p.syncedAt);
  }
}

// ------------------------------------------------------------------
// Admin endpoints
// ------------------------------------------------------------------

export async function handleFitnessAdmin(request: Request, env: AppEnv): Promise<Response> {
  const denied = adminAuthorized(request, env);
  if (denied) return denied;

  if (request.method === "PUT") {
    let body: { goals?: Record<string, Partial<Record<keyof Goals, unknown>>> };
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "invalid JSON" }, { status: 400 });
    }
    const goals: Record<string, Goals> = {};
    for (const p of PEOPLE) {
      const g = { ...DEFAULT_GOALS };
      for (const k of Object.keys(GOAL_LIMITS) as (keyof Goals)[]) {
        const v = Number(body.goals?.[p.id]?.[k] ?? DEFAULT_GOALS[k]);
        const [lo, hi] = GOAL_LIMITS[k];
        if (!Number.isInteger(v) || v < lo || v > hi) return Response.json({ error: `${p.name}'s ${k} goal must be ${lo}–${hi} minutes` }, { status: 400 });
        g[k] = v;
      }
      goals[p.id] = g;
    }
    await writeJson(env, SETTINGS_KEY, { goals } satisfies FitnessSettings);
  } else if (request.method !== "GET") {
    return Response.json({ error: "not found" }, { status: 404 });
  }

  const settings = await readSettings(env);
  const today = berlinDate();
  const week = weekOf(today);
  const records = await Promise.all(PEOPLE.map((p) => readJson<FitnessRecord>(env, recordKey(p.id))));
  return Response.json(
    {
      today,
      week,
      people: PEOPLE.map((p, i) => {
        const r = records[i] ?? EMPTY;
        return {
          id: p.id,
          name: p.name,
          goals: goalsOf(settings, p.id),
          totals: totals(r.days, today),
          tokenSet: typeof (env as unknown as Record<string, unknown>)[p.tokenEnvKey] === "string",
          days: Object.fromEntries(Object.entries(r.days).filter(([d]) => d >= shiftDate(today, -13))),
          syncedAt: r.syncedAt,
          receivedAt: r.receivedAt,
          lastPayload: r.lastPayload,
          lastResult: r.lastResult,
          rejected: r.rejected ?? [],
        };
      }),
    },
    { headers: { "cache-control": "no-store" } },
  );
}
