// Run the regular CLI in the service's private Node process. Only the ready
// line crosses to Android. The launch token never appears in argv or a URL.
const fs = require("node:fs");
const path = require("node:path");
const { randomBytes } = require("node:crypto");

process.chdir(__dirname);
process.env.HOME = __dirname;
process.env.TMPDIR = __dirname;
const token = randomBytes(32).toString("hex");
process.env.LURKLOOT_SERVE_TOKEN = token;
// The app checks for a new version itself (AndroidRelease.java).
process.env.LURKLOOT_UPDATE_CHECK = "0";
process.argv = [
  process.execPath,
  path.join(__dirname, "cli.cjs"),
  "serve",
  "--host",
  "127.0.0.1",
  "--port",
  "0",
  "--transport",
  "http",
  "--server-preferences",
  "--ready-json",
];
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...args) => {
  if (typeof chunk !== "string" || !chunk.startsWith('{"event":"ready",')) {
    return write(chunk, ...args);
  }
  const { url } = JSON.parse(chunk);
  fs.writeFileSync("ready.tmp", JSON.stringify({ url, token }), { mode: 0o600 });
  fs.renameSync("ready.tmp", "ready.json");
  process.stdout.write = write;
  return true;
};
require("./cli.cjs");
