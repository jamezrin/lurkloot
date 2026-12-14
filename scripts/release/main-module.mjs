import process from "node:process";
import { pathToFileURL } from "node:url";

// Whether a module is the script Node was started with. Comparing import.meta.url with
// `file://${process.argv[1]}` never matches on Windows (`file:///D:/a/x.mjs` against
// `file://D:\a\x.mjs`), so the script exits 0 without running its command. `windows` is only for
// tests; by default the path is read the way the current OS writes it.
export function isMainModule(moduleUrl, scriptPath = process.argv[1], { windows } = {}) {
  if (!scriptPath) return false;
  return moduleUrl === pathToFileURL(scriptPath, { windows }).href;
}
