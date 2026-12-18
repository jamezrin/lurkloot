import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { isMainModule } from "./main-module.mjs";

test("recognizes the started script on Windows and POSIX", () => {
  const windows = "file:///D:/a/lurkloot/scripts/release/cli.mjs";
  assert.equal(
    isMainModule(windows, "D:\\a\\lurkloot\\scripts\\release\\cli.mjs", { windows: true }),
    true,
  );
  assert.equal(isMainModule(windows, "D:\\a\\other.mjs", { windows: true }), false);
  const posix = "file:///srv/my%20repo/cli.mjs";
  assert.equal(isMainModule(posix, "/srv/my repo/cli.mjs", { windows: false }), true);
  assert.equal(isMainModule(posix, "/srv/other.mjs", { windows: false }), false);
});

test("a module imported without a script is not the main one", () => {
  assert.equal(isMainModule("file:///srv/cli.mjs", ""), false);
  const url = new URL("./main-module.mjs", import.meta.url).href;
  const source = `import { isMainModule } from ${JSON.stringify(url)}; console.log(isMainModule("file:///x.mjs"));`;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", source]);
  assert.equal(out.toString().trim(), "false");
});

test("the release scripts all start through isMainModule", async () => {
  for (const path of ["../cws.mjs", "../release.mjs", "./cli.mjs"]) {
    const source = await readFile(new URL(path, import.meta.url), "utf8");
    assert.match(source, /if \(isMainModule\(import\.meta\.url\)\) \{/, path);
    assert.doesNotMatch(source, /file:\/\/\$\{process\.argv/, path);
  }
});

// The desktop and CLI builds name their files after the root version, so a leg whose overlay did
// nothing must stop there instead of uploading files that publication refuses.
test("every build that overlays a version checks that it was written", async () => {
  for (const name of ["build-cli-executables.yml", "build-desktop-installers.yml"]) {
    const yaml = await readFile(
      new URL(`../../.github/workflows/${name}`, import.meta.url),
      "utf8",
    );
    assert.match(
      yaml,
      /prepare-workspace --version "\$VERSION"[^\n]*\n\s+test "\$\(node -p "require\('\.\/package\.json'\)\.version"\)" = "\$VERSION"/,
      name,
    );
  }
});

test("the Intel Mac CLI and desktop sidecar ship the same tested Node runtime", async () => {
  for (const name of ["build-cli-executables.yml", "build-desktop-installers.yml"]) {
    const yaml = await readFile(
      new URL(`../../.github/workflows/${name}`, import.meta.url),
      "utf8",
    );
    assert.equal(
      yaml.match(/node-version: (.+)/)?.[1],
      "${{ matrix.target == 'macos-x64' && '24.23.0' || '24' }}",
      name,
    );
  }
});
