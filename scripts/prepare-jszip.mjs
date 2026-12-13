/**
 * Point the bare "jszip" specifier at the dotless build before every build.
 *
 * epubjs, pptxviewjs and friends import "jszip", which the package's browser
 * field remaps to `dist/jszip.min.js`. esbuild then names the shared chunk
 * after that file — `chunks/jszip.min-<hash>.js` — and the host's chunk-name
 * pattern (`chunks/[A-Za-z0-9_-]+.js`) allows no dot: one character fails the
 * metadata parse, the frontend bundle loads as null, and the whole plugin
 * loses its surfaces. The unminified `dist/jszip.js` resolves the same code
 * (the build minifies it anyway) with a dotless name.
 *
 * The patch lives in `node_modules`, so it is re-applied here — wired as
 * `prebuild` and `postinstall` — instead of being committed.
 */
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function main() {
  const manifestPath = path.join(repoRoot, "node_modules", "jszip", "package.json");
  let raw;
  try {
    raw = await readFile(manifestPath, "utf8");
  } catch {
    // jszip is not installed (yet); nothing to patch.
    return;
  }
  const manifest = JSON.parse(raw);
  const browser = manifest.browser;
  if (browser === undefined || browser["./lib/index"] !== "./dist/jszip.min.js") {
    return; // Already dotless, or a jszip version without the remap.
  }
  browser["./lib/index"] = "./dist/jszip.js";
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log("prepare-jszip: remapped jszip's browser entry to dist/jszip.js");
}

main().catch((cause) => {
  console.error(`prepare-jszip: ${cause instanceof Error ? cause.message : String(cause)}`);
  process.exitCode = 1;
});