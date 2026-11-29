import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

const DIST = join(import.meta.dirname, "..", "packages", "sdk", "dist");
const LIMIT_BYTES = 100 * 1024;

function walk(dir) {
  const files = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) files.push(...walk(full));
    else if (full.endsWith(".js") || full.endsWith(".mjs")) files.push(full);
  }
  return files;
}

const jsFiles = walk(DIST);
if (!jsFiles.length) throw new Error(`No built JS files found in ${DIST}`);
let rawTotal = 0;
let gzipTotal = 0;
for (const f of jsFiles) {
  const buf = readFileSync(f);
  rawTotal += buf.length;
  gzipTotal += gzipSync(buf).length;
}
console.log(`@unrlzd/blindfill dist JS: raw=${(rawTotal / 1024).toFixed(1)} KB, gzip=${(gzipTotal / 1024).toFixed(1)} KB (limit 100.0 KB)`);
if (gzipTotal > LIMIT_BYTES) {
  throw new Error(`SDK bundle exceeded 100 KB gzip limit: ${gzipTotal} bytes`);
}
