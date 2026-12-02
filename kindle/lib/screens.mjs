// ============================================================
// kindle/lib/screens.mjs — the screens (Phase 8; tiles, Phase 14; one
// screen per Kindle, Phase 15; a screen each for Matt and Fiona on the
// 6 × 2 grid, Phase 17)
// A screen is a set of tiles on the grid (design.mjs GRID, cell()), each
// filled by a module. Tiles don't overlap, so on the Kindle each can be
// pasted on its own cadence; the bottom row is free for now. Every screen has the date at (0, 0) — the
// "Aktualisiere …" piece goes there; the Feld, when a screen has it,
// sits at (0, 1), so screens share one set of Kindle-drawn pieces.
// Each tile's size (small, medium, large — design.mjs TILE_SIZES) follows
// from its span, and must be one its module draws (Phase 16).
// ============================================================

import { cell, GRID, TILE_PAD, text, tile, TILE_INK, TILE_TYPE, tileSize, firstBaseline } from "./design.mjs";
import { svgOpen, W, H } from "./eink.mjs";
import * as ausdruck from "./modules/ausdruck.mjs";
import * as datum from "./modules/datum.mjs";
import * as fitness from "./modules/fitness.mjs";
import * as fondfolio from "./modules/fondfolio.mjs";
import * as foto from "./modules/foto.mjs";
import * as kino from "./modules/kino.mjs";
import * as mond from "./modules/mond.mjs";
import * as praeposition from "./modules/praeposition.mjs";
import * as tempelhof from "./modules/tempelhof.mjs";
import * as wetter from "./modules/wetter.mjs";
import * as wort from "./modules/wort.mjs";
import * as zeit from "./modules/zeit.mjs";

export const MODULES = { ausdruck, datum, fitness, fondfolio, foto, kino, mond, praeposition, tempelhof, wetter, wort, zeit };

/**
 * A tile at cell (col, row) spanning cols × rows: `tile` is its rect (on
 * screen), x/y the content's top left on screen, w/h the content's size in
 * drawing units — the tile draws at GRID.scale, TILE_PAD (drawing units)
 * inside. toScreen() turns a rect in the content into screen pixels. `tone` is the tile's style
 * (design.mjs tile()); a "bleed" tile has no container, and its module may
 * draw graphics into the padding (box.bleed) while text keeps the inset.
 * `size` follows from the span; T() throws when the module doesn't draw it.
 */
function T(module, [col, row, cols = 1, rows = 1], opts = {}) {
  const r = cell(col, row, cols, rows);
  const size = tileSize(cols, rows);
  if (!MODULES[module].sizes.includes(size)) throw new Error(`${module} at ${cols} × ${rows}: draws ${MODULES[module].sizes.join(", ")}, not ${size ?? "this span"}`);
  const k = GRID.scale;
  return { module, size, tile: r, x: r.x + TILE_PAD * k, y: r.y + TILE_PAD * k, w: r.w / k - 2 * TILE_PAD, h: r.h / k - 2 * TILE_PAD, bleed: opts.tone === "bleed" ? TILE_PAD : 0, ...opts };
}

/** A rect in tile `b`'s content (drawing units) on screen, in pixels. */
export const toScreen = (b, r) => ({ x: b.x + r.x * GRID.scale, y: b.y + r.y * GRID.scale, w: r.w * GRID.scale, h: r.h * GRID.scale });

// The tiles every screen shares.
/** Each Kindle's date tile: the same cell and tone, with the day and week of the year and of that person's life (the Zeit card folded in). */
const DATE_MATT = T("datum", [0, 0], { tone: "dark", born: "1987-12-12" });
const DATE_FIONA = T("datum", [0, 0], { tone: "dark", born: "1986-08-20" });
/** Kindle-drawn: `variant` names its piece set; one set serves every screen (same cell, same tone). */
const FELD = T("tempelhof", [0, 1], { variant: "feld", tone: "light" });

/**
 * The screens, by id: name (shown on the admin page) and tiles. Each
 * Kindle shows one (its config's `screen`): Matt's shows "matt", Fiona's
 * "fiona" (Phase 17). Each is three medium columns, read from the right:
 * the person's rings, then Kino or Wetter, then the date over the Feld
 * or the Ausdruck. The cards change with the time of day themselves
 * (the Feld countdown, tomorrow's films from 22:00).
 */
export const SCREENS = {
  matt: {
    name: "Matt",
    boxes: [
      DATE_MATT, FELD,
      // A photo for now; the Zeit card (day and week of the year) comes back later.
      T("foto", [0, 2], { tone: "bleed" }),
      T("kino", [1, 0, 1, 3], { tone: "light" }),
      T("fitness", [2, 0, 1, 2], { variant: "person", person: "Matt", tone: "dark" }),
      T("wort", [2, 2], { tone: "light", source: "phrase", offset: 183 }),
    ],
  },
  fiona: {
    name: "Fiona",
    boxes: [
      DATE_FIONA,
      T("wort", [0, 1], { tone: "light", source: "phrase" }),
      T("wetter", [1, 0, 1, 2], { variant: "mixed", tone: "fill" }),
      T("fitness", [2, 0, 1, 2], { variant: "person", person: "Fiona", tone: "dark" }),
      T("fondfolio", [2, 2], { tone: "light" }),
      T("mond", [0, 2, 2, 1], { tone: "light" }),
    ],
  },
  // The photo frame (Phase 19): no tiles. The Kindle shows the uploaded
  // photos itself, edge to edge — one, or two side by side, at random —
  // from pieces it downloads at check-in (FRAME_PARTS, api/frame.mjs);
  // the base is only its "no photos" state.
  fotos: {
    name: "Fotos",
    frame: true,
    boxes: [],
  },
};

/** Modules the Kindle draws itself (prebuilt, updated every minute); the rest come from the server. */
export const DEVICE_MODULES = new Set(["tempelhof"]);

const LABELS = { datum: "Datum", wetter: "Wetter", kino: "Im Kino", ausdruck: "Ausdruck des Tages", tempelhof: "Tempelhofer Feld", fitness: "Bewegung", praeposition: "Präposition des Tages", wort: "Wort des Tages", fondfolio: "Fondfolio", mond: "Mond", zeit: "Zeit", foto: "Foto" };

/** Screens whose content goes stale within the hour (weather, fitness) — the Kindle checks in on the interval. */
// The frame checks in hourly too, for new photos (and the admin page's exit).
export const HOURLY_SCREENS = Object.keys(SCREENS).filter((id) => SCREENS[id].frame || SCREENS[id].boxes.some((b) => MODULES[b.module].cadence === "hourly"));
/** Screens that are a photo frame (the Kindle draws them from photo pieces). */
export const FRAME_SCREENS = Object.keys(SCREENS).filter((id) => SCREENS[id].frame);

/**
 * The frame's pieces on the 1448 × 1072 canvas: a photo filling the
 * screen, and one filling a half (pasted at the left or the right).
 */
export const FRAME_PARTS = {
  full: { w: W, h: H },
  half: { w: W / 2, h: H },
};

/**
 * The frame screen as one SVG: the admin preview shows `data.foto` (the
 * day's photo) filling it; the base (shown only before any photo has
 * been downloaded) and the fallback say so in the middle.
 */
function frameSvg(data, mode) {
  let svg = svgOpen(W, H);
  if (mode === "full" && data.foto?.href) {
    svg += `<image href="${data.foto.href}" x="0" y="0" width="${W}" height="${H}" preserveAspectRatio="xMidYMid slice"/>`;
  } else {
    const lines = mode === "fallback" ? ["Keine Verbindung", "Power-Taste drücken"] : ["Noch keine Fotos", "Im Adminbereich hochladen"];
    svg += text(W / 2, H / 2 - 8, lines[0], { ...TILE_TYPE.heading, size: 48 }, { anchor: "middle" });
    svg += text(W / 2, H / 2 + 48, lines[1], { ...TILE_TYPE.body, ink: TILE_INK.muted }, { anchor: "middle" });
  }
  return svg + "</svg>";
}

/** The box a module lays out in: its content box, origin at the top left. The build uses it too. */
export const moduleBox = (b) => ({ w: b.w, h: b.h, size: b.size, variant: b.variant, tone: b.tone, person: b.person, born: b.born, bleed: b.bleed ?? 0 });

/** The Kindle-drawn boxes of a screen. */
export const deviceBoxes = (id) => SCREENS[id].boxes.filter((b) => DEVICE_MODULES.has(b.module));

/** Placeholder for a server module when the Kindle has no downloaded screen (the date tile says why). */
function placeholder(box, module) {
  // The tile's title where the card puts it: centered for a person (like the name on their rings), else left.
  const ink = { ...TILE_TYPE.label, ink: box.tone === "dark" ? "#aaaaaa" : TILE_INK.muted };
  const y = firstBaseline(TILE_TYPE.label.size);
  return box.person ? text(box.w / 2, y, box.person, ink, { anchor: "middle" }) : text(0, y, LABELS[module], ink);
}

/** A tile: its background, then `inner` (module coordinates) placed in its content box. */
export function boxSvg(b, inner) {
  return tile(b.tile, b.tone ?? "outline") + `<g transform="translate(${b.x} ${b.y}) scale(${GRID.scale})">${inner}</g>`;
}

/** One tile's content (module coordinates) for `data` in `mode` (see screenSvg). */
export function moduleSvg(b, data, mode = "full") {
  const box = moduleBox(b);
  const onDevice = DEVICE_MODULES.has(b.module);
  if (b.module === "datum") return datum.render(box, mode === "fallback" ? {} : { date: data.date, battery: data.battery });
  if (mode === "fallback" && !onDevice) return placeholder(box, b.module);
  if (b.module === "tempelhof") return tempelhof.render(box, data.tempelhof);
  if (b.module === "wetter") return wetter.render(box, data.wetter);
  if (b.module === "ausdruck") return ausdruck.render(box, data.ausdruck);
  if (b.module === "praeposition") return praeposition.render(box, data.praeposition);
  // A tile with an `offset` reads its own word (days further along the list); otherwise the screen's.
  if (b.module === "foto") return foto.render(box, data.foto);
  if (b.module === "zeit") return zeit.render(box, { date: data.date });
  if (b.module === "mond") return mond.render(box, data.mond);
  if (b.module === "fondfolio") return fondfolio.render(box, data.fondfolio);
  // A phrase tile (source: "phrase") reads the Ausdruck list; a word tile with an `offset` its own word; otherwise the screen's.
  if (b.module === "wort" && b.source === "phrase") return data.date ? wort.render(box, wort.phraseFor(data.date, b.offset ?? 0)) : "";
  if (b.module === "wort") return wort.render(box, b.offset && data.date ? wort.entryFor(data.date, undefined, b.offset) : data.wort);
  if (b.module === "fitness") return fitness.render(box, data.fitness, { date: data.date });
  if (b.module === "kino") return kino.render(box, data.kino.programme, { date: data.kino.date ?? data.date, day: data.kino.day ?? "heute", from: data.kino.from });
  return "";
}

/** A tile for `module` at cell (col, row) spanning cols × rows (the design page builds its own). */
export const tileAt = (module, rect, opts) => T(module, rect, opts);

/**
 * Render a screen to SVG. `data` supplies each module's input:
 * { date, battery, tempelhof: state, wetter: weather, kino: { programme, from, updated },
 *   ausdruck: entry, praeposition: entry, wort: entry, fitness: { people } }
 *
 * mode "full"     — everything (gallery, admin preview)
 *      "base"     — Kindle-drawn tiles left blank (the server's image for the Kindle)
 *      "fallback" — no data: the date tile says "Keine Verbindung", the others show their name
 */
export function screenSvg(id, data, mode = "full") {
  if (SCREENS[id].frame) return frameSvg(data, mode);
  let svg = svgOpen(W, H);
  for (const b of SCREENS[id].boxes) {
    if (DEVICE_MODULES.has(b.module) && mode !== "full") continue;
    svg += boxSvg(b, moduleSvg(b, data, mode));
  }
  return svg + "</svg>";
}
