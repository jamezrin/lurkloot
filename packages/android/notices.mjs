import { readFileSync, writeFileSync } from "node:fs";
import { bundledPackages } from "../cli/scripts/executable.mjs";

const { inputs } = JSON.parse(readFileSync("build/meta.json", "utf8"));
const packages = bundledPackages(Object.keys(inputs), { root: "../cli" });
writeFileSync(
  "build/assets/NOTICE.txt",
  [
    "LurkLoot Android proof of concept (GPL-3.0-or-later)",
    "Copyright (C) 2026 Jaime Martínez Rincón and contributors",
    "See LICENSE and Apache-2.0.txt for earlier contributions.",
    "Embedded Node.js https://github.com/AtFlun/nodejs-mobile/tree/v24.19.0 (node-license)",
    "Android NDK libc++ (ndk-notice). UI notices are in app/THIRD-PARTY-*.md.",
    ...packages.map(
      ({ name, version, license, text }) => `${name} ${version} (${license})\n${text ?? ""}`,
    ),
  ].join("\n\n"),
);
