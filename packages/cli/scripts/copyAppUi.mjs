// Copies the built app UI (@lurkloot/app-ui's dist/) beside the CLI bundle, to
// dist/app/, where `lurkloot serve` looks for it (src/runtime/appAssets.ts),
// and writes a brotli (.br) and a gzip (.gz) copy of each text file next to
// it. serve sends those as they are, so compressing costs nothing per request.
// Both are needed: Chromium and Firefox offer brotli over https and on
// localhost, but only gzip over plain http on a LAN.
//
//   node scripts/copyAppUi.mjs [source] [target]
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";

const here = dirname(fileURLToPath(import.meta.url));
const source = resolve(process.argv[2] ?? resolve(here, "../../app-ui/dist"));
const target = resolve(process.argv[3] ?? resolve(here, "../dist/app"));

// Fonts and images are compressed already.
const TEXT = new Set([".html", ".js", ".mjs", ".css", ".json", ".map", ".svg", ".txt"]);
// A smaller file fits in one packet with its headers either way.
const MIN_BYTES = 1024;
// One below the best: the best makes the app 2% smaller and takes three times as long, and every
// CLI build waits for it.
const BROTLI_QUALITY = 10;

if (!existsSync(resolve(source, "index.html"))) {
  process.stderr.write(`No app UI build in ${source}; run pnpm --filter @lurkloot/app-ui build\n`);
  process.exit(1);
}
rmSync(target, { recursive: true, force: true });
cpSync(source, target, { recursive: true });

const totals = { files: 0, raw: 0, br: 0, gz: 0 };
await Promise.all(
  readdirSync(target, { recursive: true, withFileTypes: true }).map(async (entry) => {
    if (!entry.isFile() || !TEXT.has(extname(entry.name).toLowerCase())) return;
    const path = join(entry.parentPath, entry.name);
    const raw = readFileSync(path);
    if (raw.length < MIN_BYTES) return;
    const [br, gz] = await Promise.all([
      promisify(brotliCompress)(raw, {
        params: {
          [constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY,
          [constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
        },
      }),
      promisify(gzip)(raw, { level: constants.Z_BEST_COMPRESSION }),
    ]);
    totals.files += 1;
    totals.raw += raw.length;
    for (const [name, data] of Object.entries({ br, gz })) {
      if (data.length >= raw.length) continue;
      writeFileSync(`${path}.${name}`, data);
      totals[name] += data.length;
    }
  }),
);
const kb = (bytes) => `${Math.round(bytes / 1000)} kB`;
process.stdout.write(
  `Copied the app UI to ${target}\nCompressed ${totals.files} text files: ${kb(totals.raw)}, ${kb(totals.br)} in brotli, ${kb(totals.gz)} in gzip\n`,
);
