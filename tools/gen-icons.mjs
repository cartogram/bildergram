#!/usr/bin/env node
// ============================================================
// tools/gen-icons.mjs — the admin page's icons (Phase 18,
// `npm run icons`): the nav's BLDRGRM mark (a Kindle with the
// screen's tiles; geometry and first layout copied from
// src/client/main.ts LOGO / LOGO_LAYOUTS[0], keep them in step) in
// pale sage on the page's forest green. Writes public/favicon.svg,
// favicon-32.png, apple-touch-icon.png and icon-192/512.png.
// ============================================================
import { readFileSync, writeFileSync } from "node:fs";
import { initWasm, Resvg } from "@resvg/resvg-wasm";
const root = process.argv[2] ?? process.cwd();
await initWasm(readFileSync(`${root}/node_modules/@resvg/resvg-wasm/index_bg.wasm`));
const layout = [[0, 0, 1, 1], [0, 1, 1, 1], [0, 2, 1, 1], [1, 0, 1, 3], [2, 0, 1, 2], [2, 2, 1, 1]];
const rect = ([c, r, cs, rs]) => ({ x: 4.5 + 5.4 * c, y: 6.5 + 3.9 * r, w: 4.2 + 5.4 * (cs - 1), h: 3.2 + 3.9 * (rs - 1) });
const r2 = (n) => Math.round(n * 100) / 100;
const mark = (ink) => `<rect x="1.75" y="3.75" width="20.5" height="16.5" rx="2.5" fill="none" stroke="${ink}" stroke-width="1.5"/>` +
  `<g fill="${ink}">` + layout.map((s, i) => { const t = rect(s); return `<rect x="${r2(t.x)}" y="${r2(t.y)}" width="${r2(t.w)}" height="${r2(t.h)}" rx="0.6"${i === 0 || i === 4 ? "" : ' opacity="0.5"'}/>`; }).join("") + `</g>`;
// The mark in pale sage on the page's forest green, inset so it reads at 16 px.
const icon = (radius) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="${radius}" fill="#0f1c12"/><g transform="translate(2.4 2.4) scale(0.8)">${mark("#e4eac8")}</g></svg>`;
writeFileSync(`${root}/public/favicon.svg`, icon(5) + "\n");
const png = (svg, size, file) => { const r = new Resvg(svg, { fitTo: { mode: "width", value: size } }); const img = r.render(); writeFileSync(`${root}/public/${file}`, img.asPng()); img.free(); r.free(); };
png(icon(0), 180, "apple-touch-icon.png"); // iOS rounds the corners itself
png(icon(5), 192, "icon-192.png");
png(icon(5), 512, "icon-512.png");
png(icon(5), 32, "favicon-32.png");
