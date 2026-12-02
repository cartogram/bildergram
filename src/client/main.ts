// ============================================================
// Admin SPA — Kindle dashboards (Phase 9–10; one screen each, Phase 15;
// Design, Phase 16; the side nav, bands and screen panel, Phase 18)
// A side nav (Devices, Add photos, Forget token, Design) beside the page.
// A Kindle's page edits its screen, check-in interval, cinemas and its
// person's exercise goals, with one Save, and shows its screen at its size
// beside it with the device's details, status and Exit dashboard. Photos
// (#fotos) is the Foto tile's library, with Add a photo in a modal. The
// Design view (#design) shows the tile design: tokens and every card,
// rendered by the renderer (kindle/lib/specimens.mjs). Talks to
// /api/admin/* with the admin token (asked for once and kept in this
// browser's localStorage).
// ============================================================

import "./styles.css";

interface ScreenInfo {
  name: string;
  /** The screen's tiles, read from the right as on the Kindle. */
  cards: string[];
  /** The modules on the screen (kindle/lib/modules), for showing only the settings that apply. */
  modules: string[];
}

interface KindleConfig {
  screen: string;
  kino: { cinemas: string[]; from: string; letterboxdUser: string; hideSeen: boolean; hiddenFilms: string[] };
  checkinMinutes: number;
  exit: boolean;
}

interface KindleStatus {
  checkedInAt: string;
  reason: string;
  battery: number | null;
  charging: boolean;
  screen: string;
  version: string;
  log: string;
  history?: [number, number][];
}

interface FitnessPerson {
  id: string;
  name: string;
  goals: { day: number; week: number; year: number };
  totals: { day: number; week: number; year: number };
  tokenSet: boolean;
  days: Record<string, number>;
  syncedAt: string | null;
  receivedAt: string | null;
  lastPayload: string;
  lastResult: string;
  /** The last post's dropped entries, with why (e.g. "2026-12-01 6731 (over 1440 min — steps?)"). */
  rejected?: string[];
}

/** No real minutes for this long means the Shortcut has stopped (or only runs while the phone is locked). */
const FITNESS_STALE_HOURS = 36;

interface FilmInfo {
  slug: string;
  title: string;
  dates: string[];
  tmdbId: string | null;
  seen: boolean;
}

interface DeviceHardware {
  model: string;
  serialPrefix: string;
  firmware: string;
  display: string;
  framebuffer: string;
  ip: string;
  jailbreak: string;
}

interface DeviceInfo {
  id: string;
  name: string;
  mac?: string;
  hardware?: DeviceHardware;
}

interface AdminState {
  device: string;
  devices: DeviceInfo[];
  config: KindleConfig;
  status: KindleStatus | null;
  cinemas: Record<string, string>;
  screens: Record<string, ScreenInfo>;
}

const TOKEN_KEY = "bildergram-admin-token";
const DEVICE_KEY = "bildergram-admin-device";
const app = document.getElementById("app")!;
let draft: KindleConfig | null = null;

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function getToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

function setToken(token: string | null): void {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    // Private mode etc. — the token then lasts for this page only.
  }
  sessionToken = token;
}

let sessionToken = getToken();

function getDevice(): string {
  try {
    return localStorage.getItem(DEVICE_KEY) ?? "kindle_01";
  } catch {
    return "kindle_01";
  }
}

let currentDevice = getDevice();

function setDevice(id: string): void {
  currentDevice = id;
  try {
    localStorage.setItem(DEVICE_KEY, id);
  } catch {
    // Remembering the device is only a convenience.
  }
}

/** Admin API path with the selected device. */
const withDevice = (path: string) => `${path}${path.includes("?") ? "&" : "?"}device=${encodeURIComponent(currentDevice)}`;

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(path, {
    ...init,
    headers: { ...(init.headers ?? {}), Authorization: `Bearer ${sessionToken ?? ""}` },
  });
  if (res.status === 401) {
    setToken(null);
    renderLogin("That token was not accepted.");
    throw new Error("unauthorized");
  }
  return res;
}

function berlinTime(iso: string): string {
  return new Date(iso).toLocaleString("en-GB", {
    timeZone: "Europe/Berlin", weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
  });
}

function ago(iso: string): string {
  const mins = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

// ------------------------------------------------------------------
// Views
// ------------------------------------------------------------------

/**
 * The loading spinner: the dashboard's 3 × 3 tiles brightening in a
 * diagonal wave (styles.css .spinner), over what's loading, in the meta
 * style. `inline` sets it on a line of text, such as Uploading….
 */
function loadingHtml(label: string, inline = false): string {
  const tiles = Array.from({ length: 9 }, (_, i) => `<i style="--d:${(i % 3) + Math.floor(i / 3)}"></i>`).join("");
  return `<div class="loading${inline ? " inline" : ""}" role="status"><span class="spinner" aria-hidden="true">${tiles}</span><span class="meta">${escapeHtml(label)}</span></div>`;
}

/** The Kindles in the side nav; replaced by the hub's list once a Kindle page loads. */
let devices: DeviceInfo[] = [
  { id: "kindle_01", name: "Matt" },
  { id: "kindle_02", name: "Fiona" },
];

const deviceSlug = (d: { name: string }) => d.name.toLowerCase();

/**
 * The mark beside BLDRGRM: a Kindle in landscape with the dashboard's 3 × 3
 * tiles inside, in two of the panel's grays, drawn on Lucide's 24 grid with
 * its 1.5 stroke to sit with the nav's icons. At rest the tiles are laid out
 * like Matt's screen; while the logo is hovered they keep refitting through
 * other layouts of the grid (`LOGO_LAYOUTS`), and settle back when it isn't.
 */
type TileSpan = [col: number, row: number, cols: number, rows: number];

/** Six tiles per layout, in the same order, so each tile moves to its new place. */
const LOGO_LAYOUTS: TileSpan[][] = [
  // Matt: three small tiles, the Kino column, a tall tile over a small one.
  [[0, 0, 1, 1], [0, 1, 1, 1], [0, 2, 1, 1], [1, 0, 1, 3], [2, 0, 1, 2], [2, 2, 1, 1]],
  // Fiona: the column shortens to the weather, the moon strip across the bottom left.
  [[0, 0, 1, 1], [0, 1, 1, 1], [0, 2, 2, 1], [1, 0, 1, 2], [2, 0, 1, 2], [2, 2, 1, 1]],
  // A wide tile across the top, tall ones down both sides.
  [[0, 0, 2, 1], [2, 0, 1, 1], [0, 1, 1, 2], [1, 1, 1, 1], [2, 1, 1, 2], [1, 2, 1, 1]],
  // One large tile, small ones around it.
  [[0, 0, 2, 2], [2, 0, 1, 1], [2, 1, 1, 1], [0, 2, 1, 1], [1, 2, 1, 1], [2, 2, 1, 1]],
  // A full column on the right; on the left a wide tile between two pairs of small ones.
  [[0, 0, 1, 1], [1, 0, 1, 1], [0, 1, 2, 1], [0, 2, 1, 1], [2, 0, 1, 3], [1, 2, 1, 1]],
];

/** A span's rectangle in the logo's 24 grid: tiles 4.2 × 3.2, 1.2 and 0.7 apart. */
const tileRect = ([c, r, cs, rs]: TileSpan) => ({ x: 4.5 + 5.4 * c, y: 6.5 + 3.9 * r, width: 4.2 + 5.4 * (cs - 1), height: 3.2 + 3.9 * (rs - 1) });

/** Tiles 1 and 5 are solid; the others a lighter gray. */
const LOGO = `<svg class="brand-mark" viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
  <rect x="1.75" y="3.75" width="20.5" height="16.5" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.5"/>
  <g fill="currentColor">${LOGO_LAYOUTS[0]
    .map((span, i) => {
      const r = tileRect(span);
      return `<rect class="tile" x="${r.x}" y="${r.y}" width="${r.width}" height="${r.height}" rx="0.6"${i === 0 || i === 4 ? "" : ' opacity="0.5"'}/>`;
    })
    .join("")}</g>
</svg>`;

let logoTimer: number | undefined;
let logoFrame = 0;

/**
 * While the logo is hovered (or focused), refit its tiles every 0.9 s, and
 * back to Matt's layout after. Each move is tweened here, on the attributes,
 * rather than with CSS transitions on x/y, which not every browser animates.
 */
function bindLogo(): void {
  const brand = document.querySelector<HTMLElement>(".brand");
  const tiles = [...document.querySelectorAll<SVGRectElement>(".brand-mark .tile")];
  if (!brand || !tiles.length) return;
  const KEYS = ["x", "y", "width", "height"] as const;
  const show = (layout: TileSpan[]) => {
    cancelAnimationFrame(logoFrame);
    // With Reduce motion on, the tiles still refit, but jump rather than glide.
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const from = tiles.map((t) => KEYS.map((k) => Number(t.getAttribute(k))));
    const to = layout.map((span) => { const r = tileRect(span); return KEYS.map((k) => r[k]); });
    const t0 = performance.now();
    const frame = (now: number) => {
      const p = still ? 1 : Math.min(1, (now - t0) / 350);
      const e = p < 0.5 ? 2 * p * p : 1 - (-2 * p + 2) ** 2 / 2; // ease in-out
      tiles.forEach((t, i) => KEYS.forEach((k, j) => t.setAttribute(k, (from[i][j] + (to[i][j] - from[i][j]) * e).toFixed(2))));
      if (p < 1) logoFrame = requestAnimationFrame(frame);
    };
    logoFrame = requestAnimationFrame(frame);
  };
  const start = () => {
    if (logoTimer !== undefined) return;
    let step = 0;
    const next = () => show(LOGO_LAYOUTS[(step = (step + 1) % LOGO_LAYOUTS.length)]);
    next();
    logoTimer = window.setInterval(next, 900);
  };
  const stop = () => {
    window.clearInterval(logoTimer);
    logoTimer = undefined;
    show(LOGO_LAYOUTS[0]);
  };
  brand.addEventListener("mouseenter", start);
  brand.addEventListener("focus", start);
  brand.addEventListener("mouseleave", stop);
  brand.addEventListener("blur", stop);
}

/** Lucide's layout-dashboard, at the right of Design in the nav. */
const DESIGN_ICON = `<svg class="nav-icon" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect width="7" height="9" x="3" y="3" rx="1"/><rect width="7" height="5" x="14" y="3" rx="1"/><rect width="7" height="9" x="14" y="12" rx="1"/><rect width="7" height="5" x="3" y="16" rx="1"/></svg>`;

/** Lucide's images, at the right of Photos in the nav. */
const PHOTOS_ICON = `<svg class="nav-icon" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M18 22H4a2 2 0 0 1-2-2V6"/><path d="m22 13-1.296-1.296a2.41 2.41 0 0 0-3.408 0L11 18"/><circle cx="12" cy="8" r="2"/><rect width="16" height="16" x="6" y="2" rx="2"/></svg>`;

/** Lucide's book, at the right of each device in the nav. */
const DEVICE_ICON = `<svg class="nav-icon" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20"/></svg>`;

/**
 * Every signed-in view: the side nav (Kindles, Add photos, and Design at the
 * bottom) beside the page. `active` is a device id, "fotos" or "design".
 */
function layout(active: string, title: string, body: string): string {
  const current = (on: boolean) => (on ? ' aria-current="page"' : "");
  return `
    <div class="shell${peekDevice ? " peeking" : ""}">
      <aside class="sidenav">
        <a class="brand" href="#" aria-label="Bildergram">${LOGO}<span>BLDRGRM</span></a>
        <nav class="nav-group" aria-label="Devices">
          <h2 class="nav-heading">Devices</h2>
          ${devices.map((d, i) => `<a class="nav-link" href="#${escapeHtml(deviceSlug(d))}"${current(d.id === active)}><span class="nav-num">${String(i + 1).padStart(2, "0")}</span>${escapeHtml(d.name)}${DEVICE_ICON}</a>`).join("")}
        </nav>
        <div class="nav-photos">
          <a class="nav-link" href="#fotos"${current(active === "fotos")}>Photos${PHOTOS_ICON}</a>
          <button type="button" class="nav-button" data-add-photo>Add photos</button>
        </div>
        <div class="nav-foot">
          <button type="button" class="nav-button" id="logout">Forget token</button>
          <a class="nav-link" href="#design"${current(active === "design")}>Design${DESIGN_ICON}</a>
        </div>
      </aside>
      <section class="peek" id="peek" aria-label="Screen preview"${peekDevice ? "" : " inert"}>
        <div class="preview" id="peek-body"></div>
      </section>
      <main>
        <header class="top">
          <h1>${escapeHtml(title)}</h1>
        </header>
        ${body}
      </main>
    </div>
    ${photoDialogHtml()}`;
}

/** The Kindle whose screen the panel beside the nav shows: the Kindle's page always has it out; null on Photos and Design. */
let peekDevice: string | null = null;
/** The rendered screen, kept while that Kindle's page is showing so a redraw of the page doesn't render it again. */
let peekUrl: string | null = null;
let peekUrlDevice: string | null = null;
let peekState: AdminState | null = null;
/** The Kindle whose screen is being rendered for the panel, so it's rendered once. */
let peekLoading: string | null = null;

/**
 * The rendered screen inside a line drawing of the Paperwhite around it, held
 * in landscape: the screens are rotated counter-clockwise onto the panel, so
 * the wider bottom bezel, with the power button on its edge, is on the left.
 */
function kindleFrame(name: string): string {
  return `<div class="kindle"><span class="kindle-button" aria-hidden="true"></span>
    <img src="${peekUrl}" alt="${escapeHtml(name)}'s screen as the Kindle shows it now" width="1448" height="1072"></div>
    ${peekState ? deviceInfoHtml(peekState) : ""}`;
}

/** Under the drawing: the Kindle's hardware (from the hub's registry) and how it's doing (from its last check-in). */
function deviceInfoHtml(state: AdminState): string {
  const d = state.devices.find((x) => x.id === state.device);
  const h = d?.hardware;
  const s = state.status;
  const row = (label: string, value: string, cls = "") => `<div${cls ? ` class="${cls}"` : ""}><dt>${label}</dt><dd>${value}</dd></div>`;
  const hardware = h
    ? [
        row("Model", escapeHtml(h.model)),
        row("Serial", `<code>${escapeHtml(h.serialPrefix)}…</code> <span class="muted">prefix only</span>`),
        row("Firmware", `<code>${escapeHtml(h.firmware)}</code>`),
        row("Display", escapeHtml(h.display)),
        row("Framebuffer", escapeHtml(h.framebuffer)),
        row("Wi-Fi MAC", `<code>${escapeHtml(d?.mac || "not set")}</code>`),
        row("IP address", `<code>${escapeHtml(h.ip)}</code>`),
        row("Jailbreak", escapeHtml(h.jailbreak)),
      ].join("")
    : "";
  const info = state.screens[state.config.screen];
  const screen = `${escapeHtml(info?.name ?? state.config.screen)}${info?.cards.length
    ? `<ol class="cards">${cardsHtml(info)}</ol>`
    : ""}`;
  const status = [
    row("Battery", s ? `${s.battery ?? "?"}%${s.charging ? " · charging" : ""}` : "—"),
    row("Last check-in", s ? `${escapeHtml(ago(s.checkedInAt))} <span class="muted">${escapeHtml(berlinTime(s.checkedInAt))}, ${escapeHtml(s.reason || "?")}</span>` : "not yet"),
    row("Dashboard", s?.version ? `<code>${escapeHtml(s.version)}</code>` : "—"),
    // Spans three of the Device rows, so Checks in lines up with IP address.
    row("Screen", screen, "span-3"),
    row("Checks in", `every ${state.config.checkinMinutes} min`),
    // In the Status column's last row, level with Jailbreak.
    exitHtml(state.config.exit),
  ].join("");
  return `<div class="specs">
      <section><h2>Device</h2><dl class="facts">${hardware}</dl></section>
      <section><h2>Status</h2><dl class="facts">${status}</dl></section>
    </div>`;
}

/**
 * Exit the dashboard: a one-shot flag the hub sends at the Kindle's next
 * check-in, when the loop stops and brings the normal Kindle UI back (it
 * stays off until it's started again from the library). Set and cancelled
 * here straight away, not with the page's Save.
 */
function exitHtml(pending: boolean): string {
  const tip = pending
    ? "The dashboard stops at the next check-in and the normal Kindle UI comes back. Cancel to keep it running."
    : "Stops the dashboard at the next check-in and brings back the normal Kindle UI.";
  return `<div class="exit-row">
      <dt>Kindle UI
        <span class="help" tabindex="0" aria-describedby="exit-tip">?<span class="tip" role="tooltip" id="exit-tip">${tip}</span></span>
      </dt>
      <dd>
        <span class="error" id="exit-msg"></span>
        ${pending
          ? `<button type="button" class="ghost" data-exit="0">Cancel exit</button>`
          : `<button type="button" class="ghost" data-exit="1">Exit dashboard</button>`}
      </dd>
    </div>`;
}

/** Set or cancel the exit for the Kindle in the panel, keeping its other settings as saved. */
async function setExit(exit: boolean): Promise<void> {
  if (!peekState) return;
  const device = peekState.device;
  const msg = document.getElementById("exit-msg");
  try {
    const res = await api(`/api/admin/kindle/config?device=${encodeURIComponent(device)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...peekState.config, exit }),
    });
    const body = (await res.json().catch(() => ({}))) as { config?: KindleConfig; error?: string };
    if (!res.ok || !body.config) throw new Error(body.error ?? `HTTP ${res.status}`);
    if (peekState.device !== device) return;
    peekState.config = body.config;
    // The page's Save sends the whole config: keep its copy in step, so it doesn't undo this.
    if (draft && currentDevice === device) draft.exit = body.config.exit;
    const panel = document.getElementById("peek-body");
    const name = devices.find((d) => d.id === device)?.name ?? device;
    if (panel) panel.innerHTML = kindleFrame(name);
  } catch (err) {
    if ((err as Error).message !== "unauthorized" && msg) msg.textContent = (err as Error).message;
  }
}

document.addEventListener("click", (e) => {
  const b = (e.target as Element).closest?.<HTMLButtonElement>("[data-exit]");
  if (b) {
    b.disabled = true;
    void setExit(b.dataset.exit === "1");
  }
});

/** The Kindle's screen as it looks now, at its own screen setting. */
async function fillPeek(deviceId: string): Promise<void> {
  const body = document.getElementById("peek-body");
  if (!body) return;
  const name = devices.find((d) => d.id === deviceId)?.name ?? deviceId;
  const show = () => (body.innerHTML = kindleFrame(name));
  if (peekUrl && peekUrlDevice === deviceId) return void show();
  body.innerHTML = `<div class="kindle"><span class="kindle-button" aria-hidden="true"></span>
      <div class="screen-placeholder">${loadingHtml(`Rendering ${name}'s screen`)}</div></div>`;
  // The page draws itself twice as it loads; one render per Kindle, which fills whichever panel is there when it's done.
  if (peekLoading === deviceId) return;
  peekLoading = deviceId;
  const q = `device=${encodeURIComponent(deviceId)}`;
  try {
    const res = await api(`/api/admin/kindle?${q}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const state = (await res.json()) as AdminState;
    const img = await api(`/api/admin/kindle/screen?screen=${encodeURIComponent(state.config.screen)}&${q}`);
    if (!img.ok) throw new Error(`HTTP ${img.status}: ${(await img.text()).slice(0, 120)}`);
    const blob = await img.blob();
    if (peekDevice !== deviceId) return; // closed, or another Kindle's arrow meanwhile
    if (peekUrl) URL.revokeObjectURL(peekUrl);
    peekUrl = URL.createObjectURL(blob);
    peekUrlDevice = deviceId;
    peekState = state;
    // The page may have been redrawn while this rendered: fill whichever panel is there now.
    const now = document.getElementById("peek-body");
    if (now) now.innerHTML = kindleFrame(name);
  } catch (err) {
    if ((err as Error).message === "unauthorized") return;
    const now = document.getElementById("peek-body");
    if (now) now.innerHTML = `<p class="error">Preview unavailable: ${escapeHtml((err as Error).message)}</p>`;
  } finally {
    if (peekLoading === deviceId) peekLoading = null;
  }
}

/** The side nav's controls (Forget token), and the Kindle's screen in the panel on its page. */
function bindLogout(): void {
  window.clearInterval(logoTimer);
  cancelAnimationFrame(logoFrame);
  logoTimer = undefined;
  bindLogo();
  bindPhotoDialog();
  document.getElementById("logout")?.addEventListener("click", () => {
    setToken(null);
    renderLogin();
  });
  if (peekDevice) void fillPeek(peekDevice);
}

function renderLogin(message = ""): void {
  app.innerHTML = `
    <main class="narrow">
      <h1>Kindle dashboard</h1>
      <form class="card" id="login">
        <label for="token">Admin token</label>
        <input id="token" type="password" autocomplete="current-password" required>
        ${message ? `<p class="error">${escapeHtml(message)}</p>` : ""}
        <button type="submit">Open</button>
        <p class="muted">The <code>ADMIN_TOKEN</code> Worker secret. It is kept in this browser only.</p>
      </form>
    </main>`;
  document.getElementById("login")!.addEventListener("submit", (e) => {
    e.preventDefault();
    setToken((document.getElementById("token") as HTMLInputElement).value.trim());
    route();
  });
}

/** Battery over the last week as an inline SVG line chart. */
function batteryChart(history: [number, number][]): string {
  if (history.length < 2) return `<p class="muted">The battery history fills in with each check-in.</p>`;
  const w = 640;
  const h = 120;
  const t0 = history[0][0];
  const t1 = history[history.length - 1][0];
  const span = Math.max(1, t1 - t0);
  const x = (t: number) => ((t - t0) / span) * w;
  const y = (b: number) => h - (b / 100) * h;
  const pts = history.map(([t, b]) => `${x(t).toFixed(1)},${y(b).toFixed(1)}`).join(" ");
  const days = Math.round(span / 86400);
  const first = history[0][1];
  const last = history[history.length - 1][1];
  const perDay = span > 6 * 3600 ? ((first - last) / span) * 86400 : null;
  return `
    <figure class="chart">
      <svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img" aria-label="Battery from ${first}% to ${last}% over ${days || "<1"} days">
        <line x1="0" y1="${y(50)}" x2="${w}" y2="${y(50)}" class="grid"/>
        <line x1="0" y1="${y(20)}" x2="${w}" y2="${y(20)}" class="grid low"/>
        <polyline points="${pts}" class="line"/>
      </svg>
      <figcaption class="muted">Last ${days > 0 ? `${days} days` : "day"}: ${first}% → ${last}%${perDay !== null && perDay > 0 ? ` · about ${perDay.toFixed(1)}% a day` : ""} · dashed line at 20%</figcaption>
    </figure>`;
}

/**
 * A band of the page: on the left its meta label (and an action, such as
 * Add a photo), closed off by a rule; on the right its contents. Rules run
 * from one side of the page frame to the other between bands; the two
 * columns stack when the page is narrow. `action` is trusted HTML. A band
 * that `needs` a module shows only while the chosen screen has it (`showRelevant`).
 */
function band(o: { meta: string; action?: string; body: string; id?: string; needs?: string }): string {
  return `<section class="band"${o.id ? ` id="${o.id}"` : ""}${o.needs ? ` data-needs="${o.needs}"` : ""}>
      <header class="band-head">
        <h2>${o.meta}</h2>
        ${o.action ? `<div class="band-action">${o.action}</div>` : ""}
      </header>
      <div class="band-body">${o.body}</div>
    </section>`;
}

function statusHtml(s: KindleStatus | null): string {
  if (!s) {
    // The empty state: centred, "No check-in yet" as a label over when the Kindle checks in.
    return `<div class="empty">
        <span class="meta">No check-in yet</span>
        <p class="muted">The Kindle checks in when it needs a screen, on its interval, and when you press its power button.</p>
      </div>`;
  }
  return `
    <dl class="facts">
      <div><dt>Last check-in</dt><dd>${escapeHtml(ago(s.checkedInAt))} <span class="muted">(${escapeHtml(berlinTime(s.checkedInAt))}, ${escapeHtml(s.reason || "?")})</span></dd></div>
      <div><dt>Battery</dt><dd>${s.battery ?? "?"}%${s.charging ? " · charging" : ""}</dd></div>
      <div><dt>Screen</dt><dd>${escapeHtml(s.screen || "?")}</dd></div>
      <div><dt>Version</dt><dd><code>${escapeHtml(s.version || "?")}</code></dd></div>
    </dl>
    ${batteryChart(s.history ?? [])}
    <details><summary>Recent log (UTC)</summary><pre>${escapeHtml(s.log || "(empty)")}</pre></details>`;
}

/** Show only the bands whose module (`data-needs`) is on the chosen screen. */
function showRelevant(info: ScreenInfo | undefined): void {
  for (const b of document.querySelectorAll<HTMLElement>(".band[data-needs]")) {
    b.hidden = !!info && !info.modules.includes(b.dataset.needs!);
  }
}

/** A screen's cards as list items, numbered (in CSS) in the order they read from the right. */
const cardsHtml = (info: ScreenInfo | undefined) => (info?.cards ?? []).map((card) => `<li>${escapeHtml(card)}</li>`).join("");

function screenHtml(c: KindleConfig, screens: Record<string, ScreenInfo>): string {
  return `<label class="inline">Show
      <select id="screen" aria-label="Screen">
        ${Object.entries(screens).map(([id, s]) => `<option value="${id}" ${id === c.screen ? "selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}
      </select></label>
    <ol class="cards" id="screen-cards">${cardsHtml(screens[c.screen])}</ol>
    <label class="inline">Check in every <input type="number" id="interval" min="15" max="360" step="15" value="${c.checkinMinutes}"> minutes</label>`;
}

function cinemasHtml(c: KindleConfig, cinemas: Record<string, string>): string {
  return `<div class="cinemas">${Object.entries(cinemas)
    .sort((a, b) => a[1].localeCompare(b[1]))
    .map(
      ([slug, name]) => `<label class="check"><input type="checkbox" value="${slug}" ${c.kino.cinemas.includes(slug) ? "checked" : ""}> ${escapeHtml(name)}</label>`,
    )
    .join("")}</div>
    <label class="inline">List screenings from <input type="time" id="kino-from" value="${c.kino.from}"></label>`;
}

/**
 * Letterboxd's "Dots mono (for dark backgrounds)" social decal, from
 * letterboxd.com/about/brand (letterboxd-decal-dots-neg-mono.svg), with its
 * white (the disc and where the dots overlap) in the nav's dim olive
 * (.lbx-paper) to sit quietly on the page; its ids are prefixed, so they
 * can't clash with the page's.
 */
const LETTERBOXD_DECAL = `<svg class="lbx-decal" viewBox="0 0 500 500" width="22" height="22" aria-hidden="true" xmlns:xlink="http://www.w3.org/1999/xlink">
  <defs>
    <rect id="lbx-path-1" x="0" y="0" width="129.847328" height="141.443299"/>
    <rect id="lbx-path-3" x="0" y="0" width="129.847328" height="141.443299"/>
  </defs>
  <g stroke="none" stroke-width="1" fill="none" fill-rule="evenodd">
    <circle class="lbx-paper" cx="250" cy="250" r="250"/>
    <g transform="translate(61, 180)">
      <ellipse fill="#202830" cx="189" cy="70" rx="70.0786517" ry="70"/>
      <g transform="translate(248.152672, 0)">
        <mask id="lbx-mask-2" fill="white"><use xlink:href="#lbx-path-1"/></mask>
        <ellipse fill="#202830" mask="url(#lbx-mask-2)" cx="59.7686766" cy="70" rx="70.0786517" ry="70"/>
      </g>
      <g>
        <mask id="lbx-mask-4" fill="white"><use xlink:href="#lbx-path-3"/></mask>
        <ellipse fill="#202830" mask="url(#lbx-mask-4)" cx="70.0786517" cy="70" rx="70.0786517" ry="70"/>
      </g>
      <path class="lbx-paper" d="M129.539326,107.063108 C122.810493,96.3149291 118.921348,83.611134 118.921348,70 C118.921348,56.388866 122.810493,43.6850709 129.539326,32.9368922 C136.268159,43.6850709 140.157303,56.388866 140.157303,70 C140.157303,83.611134 136.268159,96.3149291 129.539326,107.063108 L129.539326,107.063108 Z"/>
      <path class="lbx-paper" d="M248.460674,32.9368922 C255.189507,43.6850709 259.078652,56.388866 259.078652,70 C259.078652,83.611134 255.189507,96.3149291 248.460674,107.063108 C241.731841,96.3149291 237.842697,83.611134 237.842697,70 C237.842697,56.388866 241.731841,43.6850709 248.460674,32.9368922 L248.460674,32.9368922 Z"/>
    </g>
  </g>
</svg>`;

function filmsHtml(c: KindleConfig): string {
  // The film list first; Letterboxd, with its switch on the same line, at the bottom.
  return `<div id="films" class="films">${loadingHtml("Loading films")}</div>
    <div class="letterboxd">
      <label class="lbx-user">${LETTERBOXD_DECAL}<input type="text" id="lbx-user" value="${escapeHtml(c.kino.letterboxdUser)}" placeholder="Letterboxd user" aria-label="Letterboxd user" title="Letterboxd user" autocomplete="off" spellcheck="false"></label>
      <label class="check"><input type="checkbox" id="lbx-hide" ${c.kino.hideSeen ? "checked" : ""}> Exclude watched films</label>
    </div>`;
}

/** Short German-style date list: "24.11., 25.11., 26.11. … (9 days)". */
function filmDates(dates: string[]): string {
  const fmt = (d: string) => `${Number(d.slice(8, 10))}.${Number(d.slice(5, 7))}.`;
  return dates.length <= 3 ? dates.map(fmt).join(", ") : `${dates.slice(0, 2).map(fmt).join(", ")} … ${fmt(dates[dates.length - 1])} (${dates.length} days)`;
}

async function loadFilms(): Promise<void> {
  const box = document.getElementById("films");
  if (!box || !draft) return;
  try {
    const res = await api(withDevice("/api/admin/kindle/films"));
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 120)}`);
    const body = (await res.json()) as { films: FilmInfo[]; watched: number | null };
    const hidden = new Set(draft.kino.hiddenFilms);
    // With a Letterboxd username, how many of these films it has; without one, nothing.
    const note = body.watched === null
      ? ""
      : `<p class="muted">${body.watched} films in the Letterboxd feed; ${body.films.filter((f) => f.seen).length} of these are among them.</p>`;
    box.innerHTML = `${note}<ul class="film-list">${body.films
      .map((f) => `<li><label class="check"><input type="checkbox" data-film="${escapeHtml(f.slug)}" ${hidden.has(f.slug) ? "checked" : ""}>
          <span class="film-title">${escapeHtml(f.title)}</span></label>
          <span class="muted">${escapeHtml(filmDates(f.dates))}</span>
          ${f.seen ? `<span class="badge">seen</span>` : ""}${f.tmdbId ? "" : `<span class="muted">special</span>`}</li>`)
      .join("")}</ul>`;
  } catch (err) {
    if ((err as Error).message === "unauthorized") return;
    box.innerHTML = `<p class="error">Films unavailable: ${escapeHtml((err as Error).message)}</p>`;
  }
}

function render(state: AdminState): void {
  draft ??= structuredClone(state.config);
  const c = draft;
  devices = state.devices;
  const name = state.devices.find((d) => d.id === state.device)?.name ?? state.device;
  app.innerHTML = layout(state.device, name, `
      ${band({
        meta: "Status",
        body: statusHtml(state.status),
      })}

      <form id="config">
        ${band({
          meta: "On Display",
          body: screenHtml(c, state.screens),
        })}
        ${band({
          meta: "Cinemas",
          needs: "kino",
          body: cinemasHtml(c, state.cinemas),
        })}
        ${band({
          meta: "Films",
          needs: "kino",
          body: filmsHtml(c),
        })}
      </form>

      <form id="fitness">
        ${band({
          meta: "Body Moving",
          needs: "fitness",
          body: `<div id="fitness-body">${loadingHtml("Loading goals")}</div>`,
        })}
      </form>

      <div class="savebar">
        <span id="save-msg" class="muted">Applies at the next check-in</span>
        <button type="button" id="save">Save</button>
      </div>`);

  bindLogout();
  bindForm(state);
  showRelevant(state.screens[c.screen]);
  void loadFilms();
  void loadFitness();
}

// ------------------------------------------------------------------
// Fitness (shared by both Kindles)
// ------------------------------------------------------------------

/**
 * Body Moving: for each person (on a Kindle's page, just its owner), today,
 * this week and this year side by side, each its minutes against the goal
 * with the goal to edit under it; then the last sync and the last post.
 */
function fitnessHtml(people: FitnessPerson[]): string {
  const periods = [
    { key: "day", label: "Today", min: 5, max: 600, step: 5 },
    { key: "week", label: "This week", min: 10, max: 3000, step: 5 },
    { key: "year", label: "This year", min: 100, max: 100000, step: 100 },
  ] as const;
  return people
    .map((p) => {
      const synced = p.syncedAt ? `${escapeHtml(ago(p.syncedAt))} <span class="muted">${escapeHtml(berlinTime(p.syncedAt))}</span>` : "never";
      const stale = !p.syncedAt || Date.now() - Date.parse(p.syncedAt) > FITNESS_STALE_HOURS * 3_600_000;
      const staleNote = stale
        ? ` <span class="badge warn">stale</span><br><span class="error">No minutes for over ${FITNESS_STALE_HOURS} h. Is the Shortcut running, with the phone unlocked?</span>`
        : "";
      const rejected = p.rejected?.length
        ? `<div><dt>Rejected</dt><dd>${p.rejected.map((r) => `<span class="error">${escapeHtml(r)}</span>`).join("<br>")}</dd></div>`
        : "";
      const last = p.receivedAt
        ? `<div><dt>Last post</dt><dd><details><summary>${escapeHtml(ago(p.receivedAt))}: ${escapeHtml(p.lastResult)}</summary><pre class="log">${escapeHtml(p.lastPayload || "(empty body)")}</pre></details></dd></div>`
        : "";
      return `<div class="person">
        ${people.length > 1 ? `<strong>${escapeHtml(p.name)}</strong>` : ""}
        <div class="periods">
          ${periods
            .map(({ key, label, min, max, step }) => `<div class="period">
              <span class="meta">${label}</span>
              <span class="period-value">${p.totals[key]}<span class="muted"> / ${p.goals[key]} min</span></span>
              <label class="goal">Goal <input type="number" min="${min}" max="${max}" step="${step}" data-goal="${p.id}:${key}" value="${p.goals[key]}"></label>
            </div>`)
            .join("")}
        </div>
        <dl class="facts">
          <div><dt>Last sync</dt><dd>${synced}${staleNote}${p.tokenSet ? "" : ` <span class="error">no token set on the Worker</span>`}</dd></div>
          ${last}
          ${rejected}
        </dl>
      </div>`;
    })
    .join("");
}

/** Everyone's goals as loaded, so saving one person's keeps the others' (the hub replaces them all). */
let fitnessPeople: FitnessPerson[] = [];

async function loadFitness(): Promise<void> {
  const box = document.getElementById("fitness-body");
  const form = document.getElementById("fitness") as HTMLFormElement | null;
  if (!box || !form) return;
  try {
    const res = await api("/api/admin/fitness");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { people: FitnessPerson[] };
    fitnessPeople = body.people;
    // Just the person whose Kindle this page is (Matt's Kindle, Matt's goals).
    const name = devices.find((d) => d.id === currentDevice)?.name.toLowerCase();
    const mine = body.people.filter((p) => p.name.toLowerCase() === name);
    box.innerHTML = fitnessHtml(mine.length ? mine : body.people);
  } catch (err) {
    if ((err as Error).message === "unauthorized") return;
    box.innerHTML = `<p class="error">Fitness unavailable: ${escapeHtml((err as Error).message)}</p>`;
    return;
  }
  // Enter in a goal saves everything, like the Save button.
  form.onsubmit = (e) => {
    e.preventDefault();
    document.getElementById("save")?.click();
  };
}

/** Save the weekly goals shown on the page, if the fitness band has loaded; returns its error, if any. */
async function saveGoals(): Promise<string | null> {
  const inputs = document.querySelectorAll<HTMLInputElement>("#fitness input[data-goal]");
  if (!inputs.length) return null;
  const goals: Record<string, Record<string, number>> = Object.fromEntries(fitnessPeople.map((p) => [p.id, { ...p.goals }]));
  for (const input of inputs) {
    const [id, kind] = input.dataset.goal!.split(":");
    (goals[id] ??= {})[kind] = Number(input.value);
  }
  const res = await api("/api/admin/fitness", { method: "PUT", body: JSON.stringify({ goals }), headers: { "content-type": "application/json" } });
  const body = (await res.json().catch(() => ({}))) as { people?: FitnessPerson[]; error?: string };
  return res.ok && body.people ? null : `Goals not saved: ${body.error ?? `HTTP ${res.status}`}`;
}

function bindForm(state: AdminState): void {
  const c = draft!;
  const form = document.getElementById("config") as HTMLFormElement;
  form.addEventListener("change", (e) => {
    const el = e.target as HTMLInputElement | HTMLSelectElement;
    if (el.id === "screen") {
      c.screen = el.value;
      document.getElementById("screen-cards")!.innerHTML = cardsHtml(state.screens[el.value]);
      showRelevant(state.screens[el.value]);
    } else if (el.id === "kino-from") {
      c.kino.from = el.value;
    } else if (el.id === "lbx-user") {
      c.kino.letterboxdUser = el.value.trim();
    } else if (el.id === "lbx-hide") {
      c.kino.hideSeen = (el as HTMLInputElement).checked;
    } else if (el.dataset.film) {
      const slug = el.dataset.film;
      const set = new Set(c.kino.hiddenFilms);
      if ((el as HTMLInputElement).checked) set.add(slug);
      else set.delete(slug);
      c.kino.hiddenFilms = [...set];
    } else if (el.id === "interval") {
      c.checkinMinutes = Number(el.value);
    } else if (el.closest(".cinemas")) {
      c.kino.cinemas = [...form.querySelectorAll<HTMLInputElement>(".cinemas input:checked")].map((x) => x.value);
    }
  });
  // Enter in a field saves everything, like the Save button.
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    document.getElementById("save")?.click();
  });
  // The one Save: the goals first (the page is drawn again after the settings), then the settings.
  const save = document.getElementById("save") as HTMLButtonElement;
  save.addEventListener("click", async () => {
    const msg = document.getElementById("save-msg")!;
    save.disabled = true;
    msg.className = "muted";
    msg.textContent = "Saving…";
    try {
      const goalsError = await saveGoals();
      const res = await api(withDevice("/api/admin/kindle/config"), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(c),
      });
      const body = (await res.json().catch(() => ({}))) as { config?: KindleConfig; error?: string };
      if (!res.ok || !body.config) throw new Error(body.error ?? `Couldn't save (${res.status})`);
      draft = body.config;
      state.config = body.config;
      render(state);
      const after = document.getElementById("save-msg")!;
      after.className = goalsError ? "error" : "ok";
      after.textContent = goalsError ?? "Saved · press the power button to apply now";
    } catch (err) {
      if ((err as Error).message === "unauthorized") return;
      msg.className = "error";
      msg.textContent = (err as Error).message;
      save.disabled = false;
    }
  });
}

async function load(): Promise<void> {
  if (!sessionToken) {
    renderLogin();
    return;
  }
  const pending = devices.find((d) => d.id === currentDevice)?.name ?? "";
  app.innerHTML = layout(currentDevice, pending, `<div class="page-loading">${loadingHtml("Loading")}</div>`);
  bindLogout();
  try {
    const res = await api(withDevice("/api/admin/kindle"));
    if (res.status === 400) {
      // A remembered device that no longer exists: fall back to the first one.
      setDevice("kindle_01");
      peekDevice = currentDevice;
      return load();
    }
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      app.innerHTML = `<main><p class="error">${escapeHtml(body.error ?? `HTTP ${res.status}`)}</p></main>`;
      return;
    }
    draft = null;
    render((await res.json()) as AdminState);
  } catch (err) {
    if ((err as Error).message !== "unauthorized") {
      app.innerHTML = `<main><p class="error">${escapeHtml((err as Error).message)}</p></main>`;
    }
  }
}

// ------------------------------------------------------------------
// Design (#design)
// ------------------------------------------------------------------

interface DesignInfo {
  rendered: string;
  tokens: {
    grid: { cols: number; rows: number; col: number; row: number; gap: number; margin: number; pad: number; radius: number; firstCap: number; canvas: { w: number; h: number }; note: string };
    sizes: { name: string; cols: number; rows: number; w: number; h: number; modules: string[] }[];
    type: { name: string; size: number; bold: boolean; lead?: number; use: string }[];
    inks: { name: string; hex: string; dark: string; use: string }[];
    extraGrays: { hex: string; use: string }[];
    tileStyles: { name: string; use: string }[];
    components: { name: string; use: string }[];
  };
  specimens: { group: string; title: string; sub: string; h: number }[];
}

let designUrls: string[] = [];

const table = (head: string[], rows: string[][]) =>
  `<div class="table-wrap"><table><thead><tr>${head.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows
    .map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`)
    .join("")}</tbody></table></div>`;
const swatch = (hex: string) => (hex ? `<span class="sw" style="background:${escapeHtml(hex)}"></span><code>${escapeHtml(hex)}</code>` : "");

function designHtml(d: DesignInfo): string {
  const t = d.tokens;
  const g = t.grid;
  const groups = [...new Set(d.specimens.map((s) => s.group))];
  return `
    <section class="card">
      <h2>Tokens</h2>
      <p class="muted">The tiles as the Kindle draws them: Arimo, the panel's 16 grays, the ${g.canvas.w} × ${g.canvas.h} canvas (the Paperwhite 2 draws it at 71 %). Rendered ${escapeHtml(d.rendered)}.</p>
      <h3>Grid</h3>
      <p class="muted">${escapeHtml(g.note)}</p>
      ${table(["Cells", "Cell", "Gap", "Margin", "Padding", "Radius", "First line"], [[`${g.cols} × ${g.rows}`, `${g.col} × ${g.row}`, `${g.gap}`, `${g.margin}`, `${g.pad}`, `${g.radius}`, `capitals ${g.firstCap} below the top`]])}
      <h3>Sizes</h3>
      ${table(["Size", "Span", "Tile", "Modules"], t.sizes.map((s) => [escapeHtml(s.name), `${s.cols} × ${s.rows}`, `${s.w} × ${s.h}`, escapeHtml(s.modules.join(", "))]))}
      <h3>Type</h3>
      ${table(["Token", "Size", "Weight", "Used for"], t.type.map((x) => [escapeHtml(x.name), `${x.size}${x.lead ? ` / ${x.lead}` : ""}`, x.bold ? "bold" : "regular", escapeHtml(x.use)]))}
      <h3>Inks</h3>
      ${table(["Token", "On paper", "On dark", "Used for"], [
        ...t.inks.map((x) => [escapeHtml(x.name), swatch(x.hex), swatch(x.dark), escapeHtml(x.use)]),
        ...t.extraGrays.map((x) => ["—", swatch(x.hex), "", escapeHtml(x.use)]),
      ])}
      <h3>Tile styles</h3>
      ${table(["Style", "Used for"], t.tileStyles.map((x) => [escapeHtml(x.name), escapeHtml(x.use)]))}
      <h3>Components</h3>
      ${table(["Component", "Used for"], t.components.map((x) => [`<code>${escapeHtml(x.name)}</code>`, escapeHtml(x.use)]))}
    </section>
    ${groups
      .map(
        (group) => `<section class="card">
      <h2>${escapeHtml(group)}</h2>
      ${d.specimens
        .map((s, i) => ({ s, i }))
        .filter(({ s }) => s.group === group)
        .map(({ s, i }) => `<figure class="specimen">
          <figcaption><strong>${escapeHtml(s.title)}</strong> <span class="muted">${escapeHtml(s.sub)}</span></figcaption>
          <div class="preview" id="specimen-${i}" style="aspect-ratio: 1448 / ${s.h}">${loadingHtml("Rendering")}</div>
        </figure>`)
        .join("")}
    </section>`,
      )
      .join("")}`;
}

/** Load the specimens' images three at a time (each is a render on the renderer). */
async function loadSpecimens(d: DesignInfo): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < d.specimens.length) {
      const i = next++;
      const box = document.getElementById(`specimen-${i}`);
      if (!box) return; // the view changed
      try {
        const res = await api(`/api/admin/design/${i}.png`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const url = URL.createObjectURL(await res.blob());
        designUrls.push(url);
        box.innerHTML = `<img src="${url}" alt="${escapeHtml(d.specimens[i].title)}" width="1448" height="${d.specimens[i].h}">`;
      } catch (err) {
        if ((err as Error).message === "unauthorized") return;
        box.innerHTML = `<p class="error">Unavailable: ${escapeHtml((err as Error).message)}</p>`;
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
}

async function loadDesign(): Promise<void> {
  if (!sessionToken) {
    renderLogin();
    return;
  }
  for (const u of designUrls) URL.revokeObjectURL(u);
  designUrls = [];
  app.innerHTML = layout("design", "Design", `<div id="design"><div class="page-loading">${loadingHtml("Loading the design")}</div></div>`);
  bindLogout();
  const box = document.getElementById("design")!;
  try {
    const res = await api("/api/admin/design");
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 120)}`);
    const d = (await res.json()) as DesignInfo;
    box.innerHTML = designHtml(d);
    void loadSpecimens(d);
  } catch (err) {
    if ((err as Error).message !== "unauthorized") box.innerHTML = `<p class="error">Design unavailable: ${escapeHtml((err as Error).message)}</p>`;
  }
}

// ------------------------------------------------------------------
// Photos (#fotos, Phase 17)
// ------------------------------------------------------------------

interface Photo {
  id: string;
  name: string;
  added: string;
}

/** The Foto tile's pixels on the Paperwhite 3 (a small tile, 1 × 1 on the 3 × 3 grid). */
const PHOTO_W_TILE = 468;
const PHOTO_H_TILE = 344;
/** The photo frame's crops (Phase 19): the whole screen and half of it, uploaded as grayscale JPEGs. */
const FRAME_CROPS = { full: [1448, 1072], half: [724, 1072] } as const;

let photoUrls: string[] = [];
let photoSource: HTMLImageElement | null = null;

/**
 * The photo as the Kindle shows it, drawn into `canvas`: cropped to the
 * tile (`fx`/`fy` place the crop, 0–1), grayscale with a little contrast,
 * then Floyd–Steinberg dithered to the panel's 16 grays (multiples of 17),
 * so soft backgrounds don't band.
 */
function preparePhoto(img: HTMLImageElement, canvas: HTMLCanvasElement, fx: number, fy: number, W = PHOTO_W_TILE, H = PHOTO_H_TILE, dither = true): void {
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  const scale = Math.max(W / img.naturalWidth, H / img.naturalHeight);
  const sw = W / scale, sh = H / scale;
  const sx = (img.naturalWidth - sw) * fx, sy = (img.naturalHeight - sh) * fy;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, W, H);
  const im = ctx.getImageData(0, 0, W, H);
  const d = im.data;
  const px = new Float32Array(W * H);
  for (let i = 0; i < px.length; i++) {
    const y = 0.299 * d[4 * i] + 0.587 * d[4 * i + 1] + 0.114 * d[4 * i + 2];
    px[i] = 1.12 * y - 12;
  }
  // The photo frame's crops stay smooth gray: the renderer dithers them at each Kindle's resolution.
  if (!dither) {
    for (let i = 0; i < px.length; i++) {
      d[4 * i] = d[4 * i + 1] = d[4 * i + 2] = Math.max(0, Math.min(255, px[i]));
      d[4 * i + 3] = 255;
    }
    ctx.putImageData(im, 0, 0);
    return;
  }
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      const q = Math.max(0, Math.min(255, Math.round(px[i] / 17) * 17));
      const e = px[i] - q;
      px[i] = q;
      if (x + 1 < W) px[i + 1] += (e * 7) / 16;
      if (y + 1 < H) {
        if (x > 0) px[i + W - 1] += (e * 3) / 16;
        px[i + W] += (e * 5) / 16;
        if (x + 1 < W) px[i + W + 1] += e / 16;
      }
    }
  }
  for (let i = 0; i < px.length; i++) {
    d[4 * i] = d[4 * i + 1] = d[4 * i + 2] = px[i];
    d[4 * i + 3] = 255;
  }
  ctx.putImageData(im, 0, 0);
}

/**
 * The Add a photo modal, opened by Add photos in the nav (and the Photos
 * page): pick a file, adjust the crop on the prepared tile, upload it.
 */
function photoDialogHtml(): string {
  return `<dialog class="modal" id="photo-dialog" aria-labelledby="photo-dialog-title">
      <form method="dialog" class="modal-inner">
        <header class="modal-head">
          <h2 id="photo-dialog-title">Add a photo</h2>
          <button type="submit" class="ghost" value="close">Close</button>
        </header>
        <label class="inline">Photo <input type="file" id="photo-file" accept="image/*"></label>
        <div id="photo-edit" class="photo-edit" hidden>
          <canvas id="photo-canvas" class="photo-preview" width="${PHOTO_W_TILE}" height="${PHOTO_H_TILE}"></canvas>
          <label class="inline">Crop left–right <input type="range" id="photo-x" min="0" max="100" value="50"></label>
          <label class="inline">Crop top–bottom <input type="range" id="photo-y" min="0" max="100" value="30"></label>
        </div>
        <footer class="modal-foot">
          <a href="#fotos" class="nav-link" id="photo-library">All photos</a>
          <span class="muted" id="photo-status"></span>
          <button type="button" id="photo-upload" disabled>Upload</button>
        </footer>
      </form>
    </dialog>`;
}

// Any [data-add-photo] button opens the modal, including ones drawn after the nav was bound.
document.addEventListener("click", (e) => {
  if ((e.target as Element).closest?.("[data-add-photo]")) document.getElementById("photo-dialog")?.dispatchEvent(new Event("photo-open"));
});

/** Open the modal from any [data-add-photo] button; upload from it, then show the library. */
function bindPhotoDialog(): void {
  const dialog = document.getElementById("photo-dialog") as HTMLDialogElement | null;
  if (!dialog) return;
  const file = document.getElementById("photo-file") as HTMLInputElement;
  const canvas = document.getElementById("photo-canvas") as HTMLCanvasElement;
  const sx = document.getElementById("photo-x") as HTMLInputElement;
  const sy = document.getElementById("photo-y") as HTMLInputElement;
  const edit = document.getElementById("photo-edit")!;
  const upload = document.getElementById("photo-upload") as HTMLButtonElement;
  const status = document.getElementById("photo-status")!;
  const reset = () => {
    photoSource = null;
    file.value = "";
    edit.hidden = true;
    upload.disabled = true;
    status.textContent = "";
  };
  const redraw = () => {
    if (photoSource) preparePhoto(photoSource, canvas, Number(sx.value) / 100, Number(sy.value) / 100);
  };
  dialog.addEventListener("photo-open", () => {
    reset();
    dialog.showModal();
  });
  // A click on the backdrop (the dialog itself, outside its contents) closes it.
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog) dialog.close();
  });
  document.getElementById("photo-library")!.addEventListener("click", () => dialog.close());
  file.addEventListener("change", () => {
    const f = file.files?.[0];
    if (!f) return;
    const img = new Image();
    img.onload = () => {
      photoSource = img;
      edit.hidden = false;
      upload.disabled = false;
      status.textContent = "";
      redraw();
    };
    img.onerror = () => (status.textContent = "That file couldn't be read as an image.");
    img.src = URL.createObjectURL(f);
  });
  sx.addEventListener("input", redraw);
  sy.addEventListener("input", redraw);
  upload.addEventListener("click", async () => {
    if (!photoSource) return;
    upload.disabled = true;
    status.innerHTML = loadingHtml("Uploading", true);
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/png"));
    if (!blob) {
      status.textContent = "Couldn't prepare the photo.";
      upload.disabled = false;
      return;
    }
    try {
      const name = (file.files?.[0]?.name ?? "").replace(/\.[^.]+$/, "");
      const res = await api(`/api/admin/photos?name=${encodeURIComponent(name)}`, { method: "POST", headers: { "content-type": "image/png" }, body: blob });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 120)}`);
      // The photo frame's crops, with the same placement as the tile.
      const { id } = (await res.json()) as { id: string };
      const fx = Number(sx.value) / 100, fy = Number(sy.value) / 100;
      for (const [part, [w, h]] of Object.entries(FRAME_CROPS)) {
        const c = document.createElement("canvas");
        preparePhoto(photoSource, c, fx, fy, w, h, false);
        const jpeg = await new Promise<Blob | null>((r) => c.toBlob(r, "image/jpeg", 0.9));
        if (!jpeg) throw new Error(`couldn't prepare the ${part} crop`);
        const put = await api(`/api/admin/photos/${id}/${part}`, { method: "PUT", headers: { "content-type": "image/jpeg" }, body: jpeg });
        if (!put.ok) throw new Error(`${part} crop: HTTP ${put.status}: ${(await put.text()).slice(0, 120)}`);
      }
      dialog.close();
      // Show it in the library.
      if (location.hash === "#fotos") void loadFotos();
      else location.hash = "#fotos";
    } catch (err) {
      if ((err as Error).message !== "unauthorized") status.textContent = `Upload failed: ${(err as Error).message}`;
      upload.disabled = false;
    }
  });
}

/** The library: a grid of square cards, the first one adding a photo (no band: the grid is the page; the count is in the title). */
function photosHtml(photos: Photo[]): string {
  const add = `<li><button type="button" class="photo-add" data-add-photo>
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>
      <span class="meta">Add a photo</span>
    </button></li>`;
  return `<section class="library">
      <ul class="photos">${add}${photos
        .map((p) => `<li class="photo-card">
          <div class="photo-thumb" id="thumb-${escapeHtml(p.id)}"></div>
          <div class="photo-foot">
            <div class="photo-text">
              <span class="photo-name" title="${escapeHtml(p.name || "Photo")}">${escapeHtml(p.name || "Photo")}</span>
              <span class="photo-date">${escapeHtml(berlinTime(p.added))}</span>
            </div>
            <button type="button" class="ghost" data-delete="${escapeHtml(p.id)}">Delete</button>
          </div>
        </li>`)
        .join("")}</ul>
    </section>`;
}

async function loadFotos(): Promise<void> {
  if (!sessionToken) {
    renderLogin();
    return;
  }
  for (const u of photoUrls) URL.revokeObjectURL(u);
  photoUrls = [];
  app.innerHTML = layout("fotos", "Photos", `<div id="fotos"><div class="page-loading">${loadingHtml("Loading the photos")}</div></div>`);
  bindLogout();
  const box = document.getElementById("fotos")!;
  let photos: Photo[];
  try {
    const res = await api("/api/admin/photos");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    photos = (await res.json()) as Photo[];
  } catch (err) {
    if ((err as Error).message !== "unauthorized") box.innerHTML = `<p class="error">Photos unavailable: ${escapeHtml((err as Error).message)}</p>`;
    return;
  }
  box.innerHTML = photosHtml(photos);
  // The count beside the title on the frame line: "Photos (3)".
  const title = document.querySelector(".top h1");
  if (title) title.textContent = `Photos (${photos.length})`;

  // The list: thumbnails (they need the auth header) and delete buttons.
  for (const p of photos) {
    void api(`/api/admin/photos/${p.id}.png`).then(async (res) => {
      const el = document.getElementById(`thumb-${p.id}`);
      if (!res.ok || !el) return;
      const url = URL.createObjectURL(await res.blob());
      photoUrls.push(url);
      el.innerHTML = `<img src="${url}" alt="${escapeHtml(p.name || "Photo")}" width="${PHOTO_W_TILE}" height="${PHOTO_H_TILE}">`;
    }).catch(() => {});
  }
  for (const btn of box.querySelectorAll<HTMLButtonElement>("[data-delete]")) {
    btn.addEventListener("click", async () => {
      if (!confirm("Delete this photo?")) return;
      try {
        await api(`/api/admin/photos/${btn.dataset.delete}`, { method: "DELETE" });
        void loadFotos();
      } catch {
        // unauthorized is handled by api()
      }
    });
  }
}

/** Forget the rendered screen, so the next time a Kindle's page shows it's rendered afresh. */
function dropPeek(): void {
  if (peekUrl) URL.revokeObjectURL(peekUrl);
  peekUrl = peekUrlDevice = null;
  peekState = null;
}

/**
 * Show the view the URL names: #design, #fotos, or a Kindle by name (#matt,
 * #fiona), whose page always has its screen out in the panel beside the nav.
 */
function route(): void {
  if (location.hash === "#design" || location.hash === "#fotos") {
    peekDevice = null;
    dropPeek();
    return void (location.hash === "#design" ? loadDesign() : loadFotos());
  }
  // "#matt/screen" (the earlier address of the open screen) is the same page.
  const [slug] = decodeURIComponent(location.hash.slice(1)).split("/");
  const device = devices.find((d) => deviceSlug(d) === slug);
  if (device && device.id !== currentDevice) setDevice(device.id);
  if (peekDevice !== currentDevice) dropPeek();
  peekDevice = currentDevice;
  void load();
}

window.addEventListener("hashchange", route);
route();
