import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import { parse } from "yaml";

const root = new URL("../../.github/", import.meta.url);

async function workflow(path) {
  return parse(await readFile(new URL(path, root), "utf8"));
}

test("external actions and reusable workflows are pinned to full commit SHAs", async () => {
  for (const path of await readdir(root, { recursive: true })) {
    if (!/^(workflows[/\\].+|actions[/\\].+[/\\]action)\.ya?ml$/.test(path)) continue;
    const file = await workflow(path.replaceAll("\\", "/"));
    for (const job of Object.values(file.jobs ?? { composite: file.runs })) {
      for (const { uses } of [job, ...(job.steps ?? [])]) {
        if (!uses || uses.startsWith("./")) continue;
        assert.match(uses, /@[a-f0-9]{40}$/, `${path}: ${uses}`);
      }
    }
  }
});

test("signing keys are read only by their environment jobs", async () => {
  // A nested reusable workflow sees an environment secret only when each call declares
  // and passes its name (#1466). Callers have no environment, so they pass no value.
  const readers = [];
  for (const path of await readdir(new URL("workflows/", root))) {
    if (!/\.ya?ml$/.test(path)) continue;
    const file = await workflow(`workflows/${path}`);
    for (const [name, job] of Object.entries(file.jobs)) {
      assert.notEqual(job.secrets, "inherit", path);
      for (const key of [
        "CRX_PRIVATE_KEY",
        "CWS_SERVICE_ACCOUNT_JSON",
        "ANDROID_ALPHA_KEYSTORE",
        "ANDROID_ALPHA_PASSWORD",
      ]) {
        const { secrets, ...rest } = job;
        if (secrets?.[key] !== undefined) {
          assert.equal(secrets[key], `\${{ secrets.${key} }}`, `${path}: ${name}`);
          assert.equal(job.environment, undefined, `${path}: ${name}`);
        }
        if (JSON.stringify(rest).includes(`secrets.${key}`)) {
          readers.push([key, path, name, job.environment]);
        }
      }
    }
  }
  assert.deepEqual(readers.sort(), [
    [
      "ANDROID_ALPHA_KEYSTORE",
      "build-android.yml",
      "sign",
      "${{ inputs.version != '' && 'android-alpha' || 'android-test' }}",
    ],
    [
      "ANDROID_ALPHA_PASSWORD",
      "build-android.yml",
      "sign",
      "${{ inputs.version != '' && 'android-alpha' || 'android-test' }}",
    ],
    [
      "CRX_PRIVATE_KEY",
      "build-extension.yml",
      "finalize",
      "${{ inputs.sign_crx && 'preview' || '' }}",
    ],
    ["CWS_SERVICE_ACCOUNT_JSON", "release.yml", "publish", "production"],
  ]);
  const signer = (await workflow("workflows/build-extension.yml")).jobs["prepare-signer"];
  const refs = signer.steps
    .filter((step) => step.uses?.startsWith("actions/checkout@"))
    .map((step) => step.with.ref);
  assert.deepEqual(refs, ["${{ inputs.trusted_ref }}"]);
});
