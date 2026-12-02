// ============================================================
// Vercel function: a photo-frame piece for a Kindle (Phase 19)
//
//   GET /api/frame?src=<the hub's /api/photos/<file>>&part=full|half&device=
//     → PNG in the device's format (its width, the panel's 16 grays,
//       rotated): the photo filling the whole screen (full) or half of it
//       (half; the Kindle pastes it at the left or the right).
//
// The hub's /api/kindle/frame/<id>-<part>.png passes it through; the
// Kindle downloads each photo's two pieces once and shows them itself
// (kindle/device/dashboard.sh, frame mode). The photo is fetched from the
// hub with the renderer token, scaled to cover the piece, and dithered at
// the device's resolution (rasterize's `dither`).
// Requires `x-renderer-token` to match RENDERER_TOKEN.
// ============================================================

import { reportError } from "../kindle/lib/report.mjs";
import { DEFAULT_DEVICE, DEVICES, device as deviceFor } from "../kindle/lib/devices.mjs";
import { encodePng, initRenderer, rasterize, rotate, svgOpen, W } from "../kindle/lib/eink.mjs";
import { FRAME_PARTS } from "../kindle/lib/screens.mjs";

/** Only the hub's photo files (https, or a local hub in development). */
const SRC = /^(https:\/\/[^/\s]+|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?)\/api\/photos\/[a-z0-9]+(-full\.jpg|-half\.jpg|\.png)$/;

export async function GET(request) {
  const token = process.env.RENDERER_TOKEN;
  if (token && request.headers.get("x-renderer-token") !== token) {
    return new Response("unauthorized", { status: 401 });
  }
  const q = new URL(request.url).searchParams;
  const src = q.get("src") ?? "";
  const part = q.get("part") ?? "";
  const deviceId = q.get("device") ?? DEFAULT_DEVICE;
  if (!SRC.test(src)) return new Response("bad src", { status: 400 });
  if (!Object.hasOwn(FRAME_PARTS, part)) return new Response("bad part", { status: 400 });
  if (!Object.hasOwn(DEVICES, deviceId)) return new Response(`unknown device: ${deviceId}`, { status: 400 });
  try {
    const res = await fetch(src, { headers: token ? { "x-renderer-token": token } : {} });
    if (!res.ok) throw new Error(`photo ${src} returned ${res.status}`);
    const type = res.headers.get("content-type") ?? "image/png";
    const href = `data:${type};base64,${Buffer.from(await res.arrayBuffer()).toString("base64")}`;
    const { w, h } = FRAME_PARTS[part];
    const svg = `${svgOpen(w, h)}<image href="${href}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="xMidYMid slice"/></svg>`;
    const dev = deviceFor(deviceId);
    await initRenderer();
    // The piece at the device's scale: the full screen is its width, a half is half of it.
    const img = rasterize(svg, { width: Math.round((dev.width * w) / W), dither: true });
    return new Response(encodePng(rotate(img, dev.rotate)), { headers: { "content-type": "image/png", "cache-control": "no-store" } });
  } catch (err) {
    console.error(`[frame] ${deviceId} ${part} ${src} failed:`, err);
    await reportError(err, { fn: "frame", device: deviceId, part });
    return new Response(`frame failed: ${err instanceof Error ? err.message : String(err)}`, { status: 502 });
  }
}
