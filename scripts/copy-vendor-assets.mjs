/**
 * Refresh the vendored Vditor/Lute/Mermaid browser assets from node_modules.
 *
 * The live Markdown preview (Vditor IR mode) expects its parser, icons, i18n,
 * highlight/KaTeX styles, emoji images and Mermaid under this plugin's HTTP
 * namespace, not a public CDN. The server serves only the closed map in
 * `server.ts`, so the copies here must stay in sync with the installed
 * `vditor` package.
 *
 * Mermaid comes from Vditor's own `dist/js/mermaid` (v11.6.0, the build its
 * `mermaidRender` pins with `?v=11.6.0` and configures through the `mermaid`
 * global). The standalone `mermaid` package (v12) is only for the frontend
 * bundle's export and source-editor diagram widget; its global name and
 * config shape differ, so copying it here breaks the live editor.
 */
import { cp, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const from = (relative) => path.join(root, "node_modules", relative);
const to = (relative) => path.join(root, relative);

async function copyFile(sourceRelative, destRelative) {
  await mkdir(path.dirname(to(destRelative)), { recursive: true });
  await cp(from(sourceRelative), to(destRelative), { force: true });
}

async function copyDir(sourceRelative, destRelative) {
  await rm(to(destRelative), { recursive: true, force: true });
  await mkdir(path.dirname(to(destRelative)), { recursive: true });
  await cp(from(sourceRelative), to(destRelative), { recursive: true, force: true });
}

await Promise.all([
  copyFile("vditor/dist/js/i18n/en_US.js", "vendor/vditor-i18n/en_US.js"),
  copyFile("vditor/dist/js/icons/ant.js", "vendor/vditor-icons/ant.js"),
  copyFile("vditor/dist/js/lute/lute.min.js", "vendor/vditor-lute/lute.min.js"),
  copyFile("vditor/dist/js/mermaid/mermaid.min.js", "vendor/mermaid.min.js"),
  copyDir("vditor/dist/images/emoji", "vendor/vditor-emoji"),
  copyFile("vditor/dist/css/content-theme/light.css", "vendor/vditor-content-theme/light.css"),
  copyFile("vditor/dist/css/content-theme/dark.css", "vendor/vditor-content-theme/dark.css"),
  copyFile("vditor/dist/js/highlight.js/styles/github.min.css", "vendor/vditor-hljs/github.min.css"),
  copyFile("vditor/dist/js/highlight.js/styles/github-dark.min.css", "vendor/vditor-hljs/github-dark.min.css"),
  copyFile("vditor/dist/js/highlight.js/highlight.min.js", "vendor/vditor-hljs-js/highlight.min.js"),
  copyFile("vditor/dist/js/highlight.js/third-languages.js", "vendor/vditor-hljs-js/third-languages.js"),
  copyFile("vditor/dist/js/katex/katex.min.js", "vendor/vditor-katex/katex.min.js"),
  copyFile("vditor/dist/js/katex/mhchem.min.js", "vendor/vditor-katex/mhchem.min.js"),
  copyFile("vditor/dist/js/katex/katex.min.css", "vendor/vditor-katex/katex.min.css"),
  copyDir("vditor/dist/js/katex/fonts", "vendor/vditor-katex/fonts"),
]);

console.log("vendor assets refreshed from node_modules");
