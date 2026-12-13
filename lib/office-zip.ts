/**
 * jszip behind one local module, on purpose.
 *
 * The host names a dynamic-import chunk after the module that is imported, and
 * jszip's entry file is `dist/jszip.min.js` — so importing `jszip` directly
 * produces `chunks/jszip.min-XXXX.js`. BB's plugin-bundle validator only accepts
 * `chunks/[A-Za-z0-9_-]+.js`, rejects the bundle outright, and the plugin then
 * loads with no frontend at all (no nav panel, no file opener). Importing this
 * wrapper keeps the chunk named `office-zip-XXXX.js`, which passes.
 */
import JSZip from "jszip";

export default JSZip;
