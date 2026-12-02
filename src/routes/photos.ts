// ============================================================
// Photos (Phase 17) — the Foto tile's pictures.
//
// The admin page prepares each photo in the browser (cropped to the tile,
// grayscale, dithered to the panel's 16 grays, as a PNG) and uploads it
// here; the hub keeps them in R2, shared by both Kindles. Each screen with
// a Foto tile shows one photo a day, picked per Kindle and date, and the
// renderer fetches it from the hub with its token.
//
//   GET    /api/admin/photos              [{ id, name, added }]
//   POST   /api/admin/photos?name=        body: the PNG → { id }
//   GET    /api/admin/photos/<id>.png     the photo (for the admin page)
//   DELETE /api/admin/photos/<id>
//   GET    /api/photos/<id>.png           the photo, for the renderer (x-renderer-token)
//
// The photo frame (Phase 19) shows them edge to edge, so the admin page
// also uploads two larger grayscale JPEG crops per photo (not dithered:
// the renderer dithers at each Kindle's resolution):
//   PUT    /api/admin/photos/<id>/full    1448 × 1072 (the whole screen)
//   PUT    /api/admin/photos/<id>/half     724 × 1072 (half of it)
//   GET    /api/photos/<id>-<part>.jpg    for the renderer
// Photos uploaded before then have only the tile; frameSource() falls back to it.
// ============================================================

import { adminAuthorized, readJson, writeJson } from "../state";
import type { AppEnv } from "../types";

export interface Photo {
  id: string;
  name: string;
  added: string;
}

const INDEX = "photos/index.json";
const blobKey = (id: string) => `photos/${id}.png`;
/** The photo frame's pieces (Phase 19). */
export const FRAME_PARTS = ["full", "half"] as const;
export type FramePart = (typeof FRAME_PARTS)[number];
const partKey = (id: string, part: FramePart) => `photos/${id}-${part}.jpg`;
/** Uploads are small dithered PNGs (the tile's pixels); anything much bigger is a mistake. */
const MAX_BYTES = 2_000_000;
const ID = /^[a-z0-9]{8,32}$/;

export const listPhotos = async (env: AppEnv): Promise<Photo[]> => (await readJson<Photo[]>(env, INDEX)) ?? [];

/**
 * The file the renderer draws a frame piece from: the photo's own crop
 * for that part, or (photos uploaded before Phase 19) the tile, scaled up.
 */
export async function frameSource(env: AppEnv, id: string, part: FramePart): Promise<string | null> {
  if (!ID.test(id)) return null;
  if (await env.DISPLAY_ASSETS.head(partKey(id, part))) return `${id}-${part}.jpg`;
  return (await env.DISPLAY_ASSETS.head(blobKey(id))) ? `${id}.png` : null;
}

/**
 * The photo a Kindle shows on `date` (YYYY-MM-DD): one of the uploads,
 * the same all day, a different one per Kindle where there are several.
 * Null when there are none.
 */
export async function photoFor(env: AppEnv, device: string, date: string): Promise<string | null> {
  const photos = await listPhotos(env);
  if (!photos.length) return null;
  let h = 0;
  for (const ch of `${device}:${date}`) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return photos[h % photos.length].id;
}

const png = (body: ReadableStream | ArrayBuffer | null) =>
  new Response(body, { headers: { "content-type": "image/png", "cache-control": "no-store" } });

/** The admin endpoints (/api/admin/photos…). */
export async function handlePhotosAdmin(request: Request, env: AppEnv): Promise<Response> {
  const denied = adminAuthorized(request, env);
  if (denied) return denied;
  const url = new URL(request.url);
  const one = url.pathname.match(/^\/api\/admin\/photos\/([a-z0-9]+)(\.png)?$/);
  const piece = url.pathname.match(/^\/api\/admin\/photos\/([a-z0-9]+)\/(full|half)$/);

  if (piece && ID.test(piece[1]) && request.method === "PUT") {
    const body = await request.arrayBuffer();
    const sig = new Uint8Array(body.slice(0, 3));
    if (!(sig[0] === 0xff && sig[1] === 0xd8 && sig[2] === 0xff)) return Response.json({ error: "expected a JPEG" }, { status: 400 });
    if (body.byteLength > MAX_BYTES) return Response.json({ error: "too large" }, { status: 413 });
    if (!(await listPhotos(env)).some((p) => p.id === piece[1])) return Response.json({ error: "not found" }, { status: 404 });
    await env.DISPLAY_ASSETS.put(partKey(piece[1], piece[2] as FramePart), body, { httpMetadata: { contentType: "image/jpeg" } });
    return Response.json({ ok: true });
  }

  if (url.pathname === "/api/admin/photos" && request.method === "GET") {
    return Response.json(await listPhotos(env));
  }
  if (url.pathname === "/api/admin/photos" && request.method === "POST") {
    const body = await request.arrayBuffer();
    const sig = new Uint8Array(body.slice(0, 8));
    const isPng = sig[0] === 0x89 && sig[1] === 0x50 && sig[2] === 0x4e && sig[3] === 0x47;
    if (!isPng) return Response.json({ error: "expected a PNG" }, { status: 400 });
    if (body.byteLength > MAX_BYTES) return Response.json({ error: "too large" }, { status: 413 });
    const id = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
    const name = (url.searchParams.get("name") ?? "").slice(0, 80);
    await env.DISPLAY_ASSETS.put(blobKey(id), body, { httpMetadata: { contentType: "image/png" } });
    const photos = await listPhotos(env);
    photos.push({ id, name, added: new Date().toISOString() });
    await writeJson(env, INDEX, photos);
    return Response.json({ id });
  }
  if (one && ID.test(one[1]) && request.method === "GET") {
    const obj = await env.DISPLAY_ASSETS.get(blobKey(one[1]));
    return obj ? png(obj.body) : Response.json({ error: "not found" }, { status: 404 });
  }
  if (one && ID.test(one[1]) && request.method === "DELETE") {
    await env.DISPLAY_ASSETS.delete([blobKey(one[1]), ...FRAME_PARTS.map((p) => partKey(one[1], p))]);
    await writeJson(env, INDEX, (await listPhotos(env)).filter((p) => p.id !== one[1]));
    return Response.json({ ok: true });
  }
  return Response.json({ error: "not found" }, { status: 404 });
}

/** The renderer's endpoint (/api/photos/<id>.png), checked against RENDERER_TOKEN. */
export async function handlePhotoForRenderer(request: Request, env: AppEnv): Promise<Response> {
  if (!env.RENDERER_TOKEN || request.headers.get("x-renderer-token") !== env.RENDERER_TOKEN) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  const m = new URL(request.url).pathname.match(/^\/api\/photos\/([a-z0-9]+)(?:-(full|half)\.jpg|\.png)$/);
  if (!m || !ID.test(m[1])) return Response.json({ error: "not found" }, { status: 404 });
  const obj = await env.DISPLAY_ASSETS.get(m[2] ? partKey(m[1], m[2] as FramePart) : blobKey(m[1]));
  if (!obj) return Response.json({ error: "not found" }, { status: 404 });
  return new Response(obj.body, { headers: { "content-type": m[2] ? "image/jpeg" : "image/png", "cache-control": "no-store" } });
}
