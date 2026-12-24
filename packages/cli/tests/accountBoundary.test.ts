import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, relative, resolve } from "node:path";

// One engine per account: the registry alone knows where credentials live, run.ts alone builds
// engines and owns the shutdown signal, and @lurkloot/core learns nothing about accounts.
const here = dirname(fileURLToPath(import.meta.url));
const cliSrc = resolve(here, "../src");
const coreSrc = resolve(here, "../../core/src");

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return tsFiles(full);
    return /\.tsx?$/.test(full) ? [full] : [];
  });
}

function filesMatching(dir: string, pattern: RegExp): string[] {
  return tsFiles(dir)
    .filter((file) => pattern.test(readFileSync(file, "utf8")))
    .map((file) => relative(dir, file))
    .sort();
}

describe("CLI account boundary", () => {
  it("names credentials.json only in the account registry", () => {
    expect(filesMatching(cliSrc, /["'`]credentials\.json["'`]/)).toEqual(["accountRegistry.ts"]);
  });

  // It checks who signed in first, so no sign-in can go to somebody else's account.
  it("stores a sign-in only from auth/signIn.ts", () => {
    expect(filesMatching(cliSrc, /\bsignInAccount\b/)).toEqual([
      "accountRegistry.ts",
      join("auth", "signIn.ts"),
    ]);
  });

  it("names createAccountEngine only in accountEngine.ts and run.ts", () => {
    expect(filesMatching(cliSrc, /\bcreateAccountEngine\b/)).toEqual([
      join("runtime", "accountEngine.ts"),
      join("runtime", "run.ts"),
    ]);
  });

  it("handles shutdown signals in runtime only from run.ts", () => {
    expect(
      filesMatching(
        join(cliSrc, "runtime"),
        /process\s*\.\s*(?:once|on|addListener)\s*\(\s*["'`]SIG(?:INT|TERM)["'`]/,
      ),
    ).toEqual(["run.ts"]);
  });

  it("gives the pause document only to the owner of Pause all", () => {
    expect(filesMatching(cliSrc, /\bpausedAccounts\b/)).toEqual([
      "jsonStorage.ts",
      join("runtime", "run.ts"),
      "runtimeStorage.ts",
      "sqliteStorage.ts",
    ]);
    const uses = sourceOf("runtime/run.ts").match(/.*\bpausedAccounts\b.*/g);
    expect(uses?.map((line) => line.trim())).toEqual(["document: storage.pausedAccounts,"]);
    expect(sourceOf("runtime/run.ts")).toMatch(
      /createPauseAll\(\{[^}]*document: storage\.pausedAccounts,/,
    );
    expect(sourceOf("runtime/pauseAll.ts")).toMatch(/\bdocument\.write\(/);
  });

  it("removes registry entries only through accountRemoval", () => {
    // Storage backends have a separate method for deleting the account's documents.
    expect(
      filesMatching(cliSrc, /\bremoveAccount\b[^;]*\bfrom\s*["'][^"']*accountRegistry["']/),
    ).toEqual(["accountRemoval.ts"]);
  });

  it("lets the shared popup use control plane types only", () => {
    const uiSrc = resolve(here, "../../ui/src");
    const imports =
      /\b(?:import|export)\s+(?!type\b)[^;'"\x60]*?["']@lurkloot\/shared\/controlPlane["']|\b(?:import|require)\s*\(\s*["']@lurkloot\/shared\/controlPlane["']/;
    expect(filesMatching(uiSrc, imports)).toEqual([]);
  });

  it("keeps accounts out of @lurkloot/core", () => {
    expect(filesMatching(coreSrc, /AccountEngine|accountRegistry/)).toEqual([]);
  });
});

// The config file is the user's own, so one module writes it: the settings store, which keeps its
// comments and checks the result before it replaces the file. config.ts only creates a missing one.
const FS_IMPORT = /import\s+([^;"']+?)\s+from\s*["'](?:node:)?fs(?:\/promises)?["']/g;
const FS_DYNAMIC =
  /(?:\bimport|\brequire|getBuiltinModule)\s*\(\s*["'](?:node:)?fs(?:\/promises)?["']/;
const CAN_WRITE =
  /^(?:open|writeFile|appendFile|copyFile|cp|rename|truncate|link|symlink)(?:Sync)?$|^createWriteStream$/;

// What a source file could write files with. A whole module has no names to tell.
function fileWriters(source: string): string[] {
  const names = [...source.matchAll(FS_IMPORT)].flatMap(([, clause]) => {
    if (clause.startsWith("type ")) return [];
    const named = /^\{([\s\S]*)\}$/.exec(clause)?.[1];
    if (named === undefined) return ["fs"];
    return named
      .split(",")
      .map((name) => name.trim().split(/\s+as\s+/)[0])
      .filter((name) => CAN_WRITE.test(name) || name === "promises" || name === "default");
  });
  return FS_DYNAMIC.test(source) ? [...names, "fs"] : names;
}

function sourceOf(file: string): string {
  return readFileSync(join(cliSrc, file), "utf8");
}

describe("CLI config file boundary", () => {
  it("writes files only from modules known not to write the config, and from the store", () => {
    const writers = Object.fromEntries(
      tsFiles(cliSrc)
        .map((file) => [relative(cliSrc, file), fileWriters(readFileSync(file, "utf8")).sort()])
        .filter(([, names]) => names.length > 0),
    );
    expect(writers).toEqual({
      // The credentials and their lock.
      "accountRegistry.ts": ["openSync", "renameSync", "writeFileSync"],
      // Creates a missing config; checked below.
      "config.ts": ["writeFileSync"],
      // The --out files; checked below.
      "index.ts": ["writeFile", "writeFileSync"],
      // Syncs the documents it has already written.
      "jsonStorage.ts": ["open"],
      "settingsStore.ts": ["open", "rename"],
      // Creates the database file.
      "sqliteStorage.ts": ["openSync"],
      // Documents; checked below.
      "storage.ts": ["open", "rename"],
    });
  });

  it("creates a config only where there is none", () => {
    const writes = sourceOf("config.ts").match(/\bwriteFileSync\([^;]*;/g);
    expect(writes).toHaveLength(1);
    expect(writes?.[0]).toContain('flag: "wx"');
  });

  it("writes from a command only to the path given with --out", () => {
    expect(sourceOf("index.ts").match(/\bwriteFile(?:Sync)?\([^;]*;/g)).toEqual([
      'writeFileSync(outputPath, text, "utf8");',
      'writeFile(resolve(argv.out), report, { flag: "wx", mode: 0o600 });',
    ]);
    expect(sourceOf("index.ts")).toMatch(
      /assertExportOutputPath\(outputPath, config\);\s*writeFileSync\(outputPath,/,
    );
  });

  it("gives the document writer no path of the config itself", () => {
    expect(filesMatching(cliSrc, /\bwriteJsonAtomically\b/)).toEqual([
      "jsonStorage.ts",
      // The app's own sign-in, in its file in the auth directory.
      "runtime/webLogin.ts",
      "storage.ts",
    ]);
    expect(sourceOf("runtime/webLogin.ts")).not.toMatch(/\bconfigPath\b/);
    // The preferences sit beside the config, in a file of their own.
    const uses = sourceOf("jsonStorage.ts").match(/\bconfigPath\b[^;,)]*/g);
    expect(uses).toEqual(["configPath: string", "configPath}.preferences.json`"]);
  });

  it("edits the config's text only in the settings store", () => {
    expect(filesMatching(cliSrc, /["'][^"']*\/jsoncEdit["']/)).toEqual(["settingsStore.ts"]);
  });
});
