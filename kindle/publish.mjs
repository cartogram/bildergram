#!/usr/bin/env node
// ============================================================
// kindle/publish.mjs — updates over the air (`npm run kindle:publish
// [kindle_01 …]`, default both Kindles).
//
// Puts each Kindle's built loop (kindle/dist/<device>: dashboard.sh and
// layout.env) in R2 under kindle/<device>/release/, then release.json
// { version, assets, publishedAt } last, so a Kindle never sees a version
// whose files aren't there yet. Its next check-in gets UPDATE="<version>",
// and the loop downloads, checks and applies it (kindle/device/dashboard.sh,
// "Updates over the air"). It takes only versions whose images match its
// own (ASSETS in layout.env); anything that changes them still needs
// `npm run kindle:install` over USB or SSH.
//
// Run `npm run kindle:build` first, from a clean, committed tree: the
// version is `git describe`, and the Kindle reports it back.
// ============================================================

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { DEVICES } from "./lib/devices.mjs";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const BUCKET = "trmnl-display-assets";
const devices = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(DEVICES);

const fail = (msg) => {
  console.error(`kindle:publish: ${msg}`);
  process.exit(1);
};

const head = execFileSync("git", ["describe", "--always", "--dirty"], { cwd: REPO, encoding: "utf8" }).trim();
if (head.endsWith("-dirty")) fail("commit first: the tree has uncommitted changes, and the Kindle reports its version back");

const bundles = devices.map((id) => {
  if (!DEVICES[id]) fail(`unknown Kindle ${id} (${Object.keys(DEVICES).join(", ")})`);
  const dir = `${REPO}/kindle/dist/${id}/dashboard`;
  if (!existsSync(`${dir}/layout.env`)) fail(`no bundle for ${id}: run npm run kindle:build`);
  const layout = readFileSync(`${dir}/layout.env`, "utf8");
  const field = (k) => layout.match(new RegExp(`^${k}=(.*)$`, "m"))?.[1];
  if (field("VERSION") !== head) fail(`kindle/dist/${id} is ${field("VERSION")}, HEAD is ${head}: run npm run kindle:build`);
  if (!field("ASSETS")) fail(`kindle/dist/${id} has no ASSETS: run npm run kindle:build`);
  return { id, dir, version: head, assets: field("ASSETS") };
});

const put = (key, file, type) =>
  execFileSync("npx", ["wrangler", "r2", "object", "put", `${BUCKET}/${key}`, "--file", file, "--content-type", type, "--remote"], {
    cwd: REPO,
    stdio: ["ignore", "ignore", "inherit"],
  });

const tmp = mkdtempSync(`${tmpdir()}/kindle-publish-`);
for (const b of bundles) {
  put(`kindle/${b.id}/release/dashboard.sh`, `${b.dir}/bin/dashboard.sh`, "text/plain");
  put(`kindle/${b.id}/release/layout.env`, `${b.dir}/layout.env`, "text/plain");
  const meta = `${tmp}/${b.id}.json`;
  writeFileSync(meta, JSON.stringify({ version: b.version, assets: b.assets, publishedAt: new Date().toISOString() }));
  put(`kindle/${b.id}/release/release.json`, meta, "application/json");
  console.log(`${b.id}: published ${b.version} (assets ${b.assets}); it updates at its next check-in if its images match`);
}
