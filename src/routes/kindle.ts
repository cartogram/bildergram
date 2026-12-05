// ============================================================
// Kindle hub (Phase 9–10; one screen per Kindle since Phase 15) —
// config, status and screen images for the Kindle dashboards
// (kindle/device/dashboard.sh), per device.
//
// Device endpoints (Access-Token = the device's DEVICE_TOKEN_KINDLE_0x):
//   POST /api/kindle/checkin               body: log tail; query: battery, charging,
//                                          screen, version, reason
//                                          → shell-safe env (SCREEN, CHECKIN_MINUTES, …)
//   GET  /api/kindle/screen/<id>.png?day=&battery=
//                                          the screen's base (rotated, for eips)
//   GET  /api/kindle/release/<dashboard.sh|layout.env>
//                                          the published loop (updates over the air)
//
// Updates over the air: `npm run kindle:publish` puts each Kindle's
// script and layout.env in R2 (kindle/<device>/release/, with
// release.json { version, assets, publishedAt }); a check-in from a Kindle
// on another version gets UPDATE="<version>" and downloads them.
//
// Admin endpoints (Authorization: Bearer ADMIN_TOKEN; ?device=kindle_0x,
// default kindle_01):
//   GET  /api/admin/kindle                 { device, devices, config, status, cinemas, screens }
//   PUT  /api/admin/kindle/config          replace the device's config
//   GET  /api/admin/kindle/screen?screen=  full preview of a screen (PNG) at the device's size
//   GET  /api/admin/kindle/films           films at the device's cinemas, marked seen (Letterboxd)
//
// Screens are rendered by the Vercel function (RENDERER_URL); the
// Worker only passes bytes through, which keeps it far under the free
// plan's CPU limit. State lives in R2 as small JSON objects.
// ============================================================

import { DEVICES, authenticateDevice, deviceById } from "../devices";
import { reportBack, reportDeviceLog, reportSilent } from "../monitoring";
import { adminAuthorized, readJson, writeJson } from "../state";
import type { AppEnv } from "../types";
import { fitnessParam } from "./fitness";
import { FRAME_PARTS, type FramePart, frameSource, listPhotos, photoFor } from "./photos";

/** The screens kindle/lib/screens.mjs defines (ids, German names, what they show). */
export const SCREENS = {
  // For the admin page (keep in step with kindle/lib/screens.mjs): `cards`, the screen's tiles read from the
  // right as on the Kindle; `modules`, the modules on it, so the page shows only the settings that apply.
  matt: {
    name: "Matt",
    cards: ["Matt's exercise rings", "Phrase of the day", "Kino tonight (full column)", "Date, with day and week", "Tempelhofer Feld gauge", "Photo"],
    modules: ["fitness", "wort", "kino", "datum", "tempelhof", "foto"],
  },
  fiona: {
    name: "Fiona",
    cards: ["Fiona's exercise rings", "Fondfolio orders this month", "Weather", "Date, with day and week", "Phrase of the day", "Moon phases"],
    modules: ["fitness", "fondfolio", "wetter", "datum", "wort", "mond"],
  },
  // The photo frame (Phase 19): the Kindle shows the uploaded photos itself (frame.txt, frame pieces).
  fotos: {
    name: "Fotos",
    cards: ["Photos, edge to edge: one, or two side by side, at random — a new one every 5 s while plugged in, every 15 min on battery"],
    modules: ["foto"],
  },
} as const;
export type Screen = keyof typeof SCREENS;

/** Screens with the Fondfolio card (kindle/lib/screens.mjs): they get this month's order count. */
const FONDFOLIO_SCREENS = new Set<string>(["fiona"]);

/**
 * This month's Fondfolio orders, from Fondfolio's dashboard (FONDFOLIO_URL,
 * Bearer FONDFOLIO_TOKEN), or null when it isn't configured or doesn't
 * answer within 8 s (a cold function and database can take a few
 * seconds) — the card then shows a dash rather than holding up the
 * screen. Failures are logged (wrangler tail, the Workers dashboard).
 */
async function fondfolioOrders(env: AppEnv): Promise<number | null> {
  if (!env.FONDFOLIO_URL || !env.FONDFOLIO_TOKEN) {
    console.warn("[fondfolio] not configured: FONDFOLIO_URL or FONDFOLIO_TOKEN missing");
    return null;
  }
  const t0 = Date.now();
  try {
    const res = await fetch(env.FONDFOLIO_URL, { headers: { Authorization: `Bearer ${env.FONDFOLIO_TOKEN}` }, signal: AbortSignal.timeout(8000) });
    if (!res.ok) {
      console.warn(`[fondfolio] HTTP ${res.status} after ${Date.now() - t0} ms: ${(await res.text()).slice(0, 120)}`);
      return null;
    }
    const body = (await res.json()) as { orders?: unknown };
    if (!Number.isInteger(body.orders) || (body.orders as number) < 0) {
      console.warn(`[fondfolio] unexpected body after ${Date.now() - t0} ms: ${JSON.stringify(body).slice(0, 120)}`);
      return null;
    }
    console.log(`[fondfolio] ${body.orders} orders (${Date.now() - t0} ms)`);
    return body.orders as number;
  } catch (err) {
    console.warn(`[fondfolio] failed after ${Date.now() - t0} ms: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/** Screens with a Foto tile (kindle/lib/screens.mjs): they get the day's photo. */
const FOTO_SCREENS = new Set<string>(["matt", "fotos"]);

/** Screens showing the fitness module (kindle/lib/screens.mjs). */
const FITNESS_SCREENS = new Set<string>(["matt", "fiona"]);

export interface KindleConfig {
  /** The one screen this Kindle shows (its cards change with the time of day themselves). */
  screen: Screen;
  kino: {
    cinemas: string[];
    from: string;
    /** Public Letterboxd account whose logged films can be left out of IM KINO. */
    letterboxdUser: string;
    /** Leave out films in that account's feed (matched by TMDB id). */
    hideSeen: boolean;
    /** Yorck film slugs hidden by hand. */
    hiddenFilms: string[];
  };
  /** How often the Kindle checks in (the screen has hourly cards: weather, exercise). */
  checkinMinutes: number;
  /** One-shot: the next check-in tells the Kindle to return to its normal UI. */
  exit: boolean;
}

export interface KindleStatus {
  checkedInAt: string;
  reason: string;
  battery: number | null;
  charging: boolean;
  screen: string;
  version: string;
  log: string;
  /** Battery readings from check-ins over the last week: [epoch seconds, %]. */
  history: [number, number][];
}

const configKey = (device: string) => `kindle/${device}/config.json`;
const statusKey = (device: string) => `kindle/${device}/status.json`;
/** Set while a Kindle's silence has been reported (watchKindles), cleared by its next check-in. */
const silentKey = (device: string) => `kindle/${device}/silent.json`;
interface Silent {
  /** The last check-in before the silence */
  since: string;
  reportedAt: string;
}

/**
 * The cron trigger (every 15 minutes): a Kindle that hasn't checked in
 * for more than two of its check-in intervals is reported to Sentry, once
 * per silence.
 */
export async function watchKindles(env: AppEnv): Promise<void> {
  for (const device of DEVICES) {
    const status = await readJson<KindleStatus>(env, statusKey(device.id));
    if (!status?.checkedInAt) continue;
    const minutes = (Date.now() - Date.parse(status.checkedInAt)) / 60_000;
    const { checkinMinutes } = await readConfig(env, device.id);
    if (minutes <= 2 * checkinMinutes) continue;
    if (await readJson<Silent>(env, silentKey(device.id))) continue;
    await writeJson(env, silentKey(device.id), { since: status.checkedInAt, reportedAt: new Date().toISOString() });
    reportSilent(env, device.id, device.name, status.checkedInAt, minutes);
  }
}
const HISTORY_SECONDS = 7 * 86_400;

export const DEFAULT_CONFIG: KindleConfig = {
  screen: "matt",
  kino: { cinemas: ["rollberg", "passage", "neues-off"], from: "18:00", letterboxdUser: "", hideSeen: false, hiddenFilms: [] },
  checkinMinutes: 60,
  exit: false,
};

/** The screen each Kindle starts with (kindle/lib/devices.mjs `screen`): Matt's shows "matt", Fiona's "fiona". */
const DEFAULT_SCREENS: Record<string, Screen> = { kindle_01: "matt", kindle_02: "fiona" };
const defaultConfig = (device: string): KindleConfig => ({ ...DEFAULT_CONFIG, screen: DEFAULT_SCREENS[device] ?? DEFAULT_CONFIG.screen });

/** Yorck cinemas (slug → name), from yorck.de/kinos. */
export const YORCK_CINEMAS: Record<string, string> = {
  "babylon-kreuzberg": "Babylon Kreuzberg",
  "blauer-stern": "Blauer Stern",
  "capitol-dahlem": "Capitol Dahlem",
  "cinema-paris": "Cinema Paris",
  "delphi-filmpalast": "Delphi Filmpalast",
  "delphi-lux": "delphi LUX",
  "filmtheater-am-friedrichshain": "Filmtheater am Friedrichshain",
  "kant-kino": "Kant Kino",
  "kino-international": "Kino International",
  "neues-off": "Neues Off",
  odeon: "Odeon",
  passage: "Passage",
  rollberg: "Rollberg",
  yorck: "Yorck",
};

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const isScreen = (s: unknown): s is Screen => typeof s === "string" && Object.hasOwn(SCREENS, s);

// ------------------------------------------------------------------
// State
// ------------------------------------------------------------------

/** Configs from before Phase 15 had a daily `schedule` instead of one `screen`; they get the default. */
function migrate(c: Partial<KindleConfig>, device: string): KindleConfig {
  const parsed = parseConfig({ ...defaultConfig(device), ...c, screen: isScreen(c.screen) ? c.screen : defaultConfig(device).screen });
  return typeof parsed === "string" ? defaultConfig(device) : parsed;
}

async function readConfig(env: AppEnv, device: string): Promise<KindleConfig> {
  const stored = await readJson<KindleConfig>(env, configKey(device));
  return stored ? migrate(stored, device) : defaultConfig(device);
}

/** Validate an admin-supplied config; returns an error message or the clean config. */
export function parseConfig(input: unknown): KindleConfig | string {
  const c = input as Partial<KindleConfig> | null;
  if (!c) return "config must be an object";
  if (!isScreen(c.screen)) return `unknown screen: ${JSON.stringify(c.screen)}`;

  const cinemas = Array.isArray(c.kino?.cinemas) ? c.kino.cinemas.filter((s) => s in YORCK_CINEMAS) : [];
  if (cinemas.length === 0) return "choose at least one cinema";
  const from = typeof c.kino?.from === "string" && HHMM.test(c.kino.from) ? c.kino.from : "18:00";
  const letterboxdUser = typeof c.kino?.letterboxdUser === "string" ? c.kino.letterboxdUser.trim() : "";
  if (letterboxdUser && !/^[A-Za-z0-9_]{1,40}$/.test(letterboxdUser)) return "Letterboxd username: letters, digits and _ only";
  const hiddenFilms = Array.isArray(c.kino?.hiddenFilms)
    ? [...new Set(c.kino.hiddenFilms.filter((s): s is string => typeof s === "string" && /^[a-z0-9-]{1,120}$/.test(s)))].slice(0, 200)
    : [];
  const minutes = Number(c.checkinMinutes ?? DEFAULT_CONFIG.checkinMinutes);
  if (!Number.isInteger(minutes) || minutes < 15 || minutes > 360) return "check-in interval must be 15–360 minutes";
  return {
    screen: c.screen,
    kino: { cinemas, from, letterboxdUser, hideSeen: c.kino?.hideSeen === true && Boolean(letterboxdUser), hiddenFilms },
    checkinMinutes: minutes,
    exit: c.exit === true,
  };
}

// ------------------------------------------------------------------
// Vercel renderer
// ------------------------------------------------------------------

async function renderScreen(env: AppEnv, device: string, config: KindleConfig, params: Record<string, string>, hub: string): Promise<Response> {
  if (!env.RENDERER_URL) return new Response("RENDERER_URL is not configured", { status: 503 });
  const url = new URL("/api/screen", env.RENDERER_URL);
  url.searchParams.set("device", device);
  url.searchParams.set("cinemas", config.kino.cinemas.join(","));
  url.searchParams.set("from", config.kino.from);
  if (config.kino.hideSeen && config.kino.letterboxdUser) url.searchParams.set("letterboxd", config.kino.letterboxdUser);
  if (config.kino.hiddenFilms.length) url.searchParams.set("hide", config.kino.hiddenFilms.join(","));
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  // Screens with the fitness module get everyone's exercise minutes (the iPhones post them here).
  if (FITNESS_SCREENS.has(params.screen)) url.searchParams.set("fitness", await fitnessParam(env, params.date ?? berlinToday()));
  // Screens with the Fondfolio card get this month's order count (left out when Fondfolio doesn't answer).
  if (FONDFOLIO_SCREENS.has(params.screen)) {
    const orders = await fondfolioOrders(env);
    if (orders !== null) url.searchParams.set("fondfolio", String(orders));
  }
  // Screens with a Foto tile get the day's photo: the renderer fetches it from this hub with its token.
  if (FOTO_SCREENS.has(params.screen)) {
    const photo = await photoFor(env, device, params.date ?? berlinToday());
    if (photo) url.searchParams.set("foto", `${hub}/api/photos/${photo}.png`);
  }
  const res = await fetch(url, { headers: env.RENDERER_TOKEN ? { "x-renderer-token": env.RENDERER_TOKEN } : {} });
  return new Response(res.body, {
    status: res.status,
    headers: { "content-type": res.headers.get("content-type") ?? "image/png", "cache-control": "no-store" },
  });
}

/** The loop published for a Kindle (kindle/publish.mjs). */
interface Release {
  version: string;
  assets: string;
  publishedAt: string;
}
const releaseKey = (id: string, file: string) => `kindle/${id}/release/${file}`;
/** Versions go into the shell-safe reply (git describe output). */
const SAFE_VERSION = /^[A-Za-z0-9._-]{1,40}$/;

/** Berlin calendar date (YYYY-MM-DD) now. */
const berlinToday = () => new Date().toLocaleDateString("en-CA", { timeZone: "Europe/Berlin" });

// ------------------------------------------------------------------
// Device endpoints
// ------------------------------------------------------------------

export async function handleKindleDevice(request: Request, env: AppEnv): Promise<Response> {
  const device = authenticateDevice(request, env);
  if (!device) return new Response("unauthorized", { status: 401 });
  const id = device.id;
  const url = new URL(request.url);
  const q = url.searchParams;

  if (url.pathname === "/api/kindle/checkin" && request.method === "POST") {
    const config = await readConfig(env, id);
    const previous = await readJson<KindleStatus>(env, statusKey(id));
    const nowSec = Math.floor(Date.now() / 1000);
    const battery = q.has("battery") && /^\d{1,3}$/.test(q.get("battery")!) ? Number(q.get("battery")) : null;
    const history = (previous?.history ?? []).filter(([t]) => t > nowSec - HISTORY_SECONDS);
    if (battery !== null) history.push([nowSec, battery]);
    const status: KindleStatus = {
      checkedInAt: new Date().toISOString(),
      reason: (q.get("reason") ?? "").slice(0, 40),
      battery,
      charging: q.get("charging") === "1",
      screen: (q.get("screen") ?? "").slice(0, 20),
      version: (q.get("version") ?? "").slice(0, 40),
      log: (await request.text()).slice(-4000),
      history: history.slice(-500),
    };
    await writeJson(env, statusKey(id), status);

    // Sentry: any new warnings in its log, and "back" after a reported silence.
    reportDeviceLog(env, id, previous?.log, status.log);
    const silent = await readJson<Silent>(env, silentKey(id));
    if (silent) {
      await env.DISPLAY_ASSETS.delete(silentKey(id));
      reportBack(env, id, device.name, silent.since);
    }

    // The exit flag is one-shot, so the next start from the library isn't
    // sent straight back out.
    if (config.exit) await writeJson(env, configKey(id), { ...config, exit: false });

    // Shell-safe KEY="value" lines; the Kindle validates them before use.
    const lines = [
      `SCREEN="${config.screen}"`,
      `CHECKIN_MINUTES=${config.checkinMinutes}`,
      `EXIT=${config.exit ? 1 : 0}`,
      `SERVER_TIME=${nowSec}`,
    ];
    const release = await readJson<Release>(env, releaseKey(id, "release.json"));
    if (release && SAFE_VERSION.test(release.version) && release.version !== status.version) lines.push(`UPDATE="${release.version}"`);
    return new Response(lines.join("\n") + "\n", {
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }

  // The photo frame (Phase 19): the photos to show (one id per line), and each one's pieces in this Kindle's format.
  if (url.pathname === "/api/kindle/frame.txt" && request.method === "GET") {
    const ids = (await listPhotos(env)).map((p) => p.id);
    return new Response(ids.map((i) => `${i}\n`).join(""), { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
  }
  const fp = url.pathname.match(/^\/api\/kindle\/frame\/([a-z0-9]+)-([a-z]+)\.png$/);
  if (fp && request.method === "GET") {
    if (!(FRAME_PARTS as readonly string[]).includes(fp[2])) return new Response("unknown part", { status: 404 });
    if (!env.RENDERER_URL) return new Response("RENDERER_URL is not configured", { status: 503 });
    const file = await frameSource(env, fp[1], fp[2] as FramePart);
    if (!file) return new Response("unknown photo", { status: 404 });
    const r = new URL("/api/frame", env.RENDERER_URL);
    r.searchParams.set("src", `${url.origin}/api/photos/${file}`);
    r.searchParams.set("part", fp[2]);
    r.searchParams.set("device", id);
    const res = await fetch(r, { headers: env.RENDERER_TOKEN ? { "x-renderer-token": env.RENDERER_TOKEN } : {} });
    return new Response(res.body, { status: res.status, headers: { "content-type": res.headers.get("content-type") ?? "image/png", "cache-control": "no-store" } });
  }

  const rel = url.pathname.match(/^\/api\/kindle\/release\/(dashboard\.sh|layout\.env)$/);
  if (rel && request.method === "GET") {
    const obj = await env.DISPLAY_ASSETS.get(releaseKey(id, rel[1]));
    if (!obj) return new Response("no release", { status: 404 });
    return new Response(obj.body, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
  }

  const m = url.pathname.match(/^\/api\/kindle\/screen\/([a-z]+)\.png$/);
  if (m && request.method === "GET") {
    if (!isScreen(m[1])) return new Response("unknown screen", { status: 404 });
    const day = DAY.test(q.get("day") ?? "") ? q.get("day")! : berlinToday();
    const params: Record<string, string> = { screen: m[1], date: day };
    if (/^\d{1,3}$/.test(q.get("battery") ?? "")) params.battery = q.get("battery")!;
    return renderScreen(env, id, await readConfig(env, id), params, new URL(request.url).origin);
  }

  return new Response("not found", { status: 404 });
}

// ------------------------------------------------------------------
// Admin endpoints
// ------------------------------------------------------------------

export async function handleKindleAdmin(request: Request, env: AppEnv): Promise<Response> {
  const denied = adminAuthorized(request, env);
  if (denied) return denied;
  const url = new URL(request.url);
  const id = url.searchParams.get("device") ?? "kindle_01";
  if (!deviceById(id)) return Response.json({ error: `unknown device: ${id}` }, { status: 400 });

  if (url.pathname === "/api/admin/kindle" && request.method === "GET") {
    return Response.json(
      {
        device: id,
        devices: DEVICES.map((d) => ({ id: d.id, name: d.name, mac: d.macAddress, hardware: d.hardware })),
        config: await readConfig(env, id),
        status: await readJson<KindleStatus>(env, statusKey(id)),
        cinemas: YORCK_CINEMAS,
        screens: SCREENS,
      },
      { headers: { "cache-control": "no-store" } },
    );
  }

  if (url.pathname === "/api/admin/kindle/config" && request.method === "PUT") {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "invalid JSON" }, { status: 400 });
    }
    const parsed = parseConfig(body);
    if (typeof parsed === "string") return Response.json({ error: parsed }, { status: 400 });
    await writeJson(env, configKey(id), parsed);
    return Response.json({ config: parsed });
  }

  if (url.pathname === "/api/admin/kindle/screen" && request.method === "GET") {
    const screen = url.searchParams.get("screen");
    if (!isScreen(screen)) return Response.json({ error: "unknown screen" }, { status: 400 });
    const status = await readJson<KindleStatus>(env, statusKey(id));
    const params: Record<string, string> = { screen, preview: "1", date: berlinToday() };
    if (status?.battery != null) params.battery = String(status.battery);
    return renderScreen(env, id, await readConfig(env, id), params, new URL(request.url).origin);
  }

  if (url.pathname === "/api/admin/kindle/films" && request.method === "GET") {
    if (!env.RENDERER_URL) return Response.json({ error: "RENDERER_URL is not configured" }, { status: 503 });
    const config = await readConfig(env, id);
    const films = new URL("/api/films", env.RENDERER_URL);
    films.searchParams.set("cinemas", config.kino.cinemas.join(","));
    // Always mark seen films when a username is set, even if hiding is off.
    if (config.kino.letterboxdUser) films.searchParams.set("letterboxd", config.kino.letterboxdUser);
    const res = await fetch(films, { headers: env.RENDERER_TOKEN ? { "x-renderer-token": env.RENDERER_TOKEN } : {} });
    return new Response(res.body, {
      status: res.status,
      headers: { "content-type": res.headers.get("content-type") ?? "application/json", "cache-control": "no-store" },
    });
  }

  return Response.json({ error: "not found" }, { status: 404 });
}
