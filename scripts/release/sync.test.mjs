import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { defaultVerify, syncBranches } from "./sync.mjs";

const exec = promisify(execFile);

async function git(cwd, ...args) {
  return exec("git", args, { cwd });
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "lurkloot-sync-"));
  const remote = join(root, "remote.git");
  const seed = join(root, "seed");
  await exec("git", ["init", "--bare", remote]);
  await exec("git", ["clone", remote, seed]);
  await git(seed, "config", "user.name", "Test");
  await git(seed, "config", "user.email", "test@example.com");
  await git(seed, "switch", "-c", "main");
  await writeFile(join(seed, "shared.txt"), "base\n");
  await git(seed, "add", "shared.txt");
  await git(seed, "commit", "-m", "base");
  await git(seed, "push", "origin", "main");
  await git(seed, "switch", "-c", "develop");
  await git(seed, "push", "origin", "develop");
  return { root, remote, seed };
}

test("fast-forwards develop to verified main", async () => {
  const { seed } = await fixture();
  await git(seed, "switch", "main");
  await writeFile(join(seed, "main.txt"), "released\n");
  await git(seed, "add", "main.txt");
  await git(seed, "commit", "-m", "release");
  await git(seed, "push", "origin", "main");
  let verified = false;
  const result = await syncBranches({
    cwd: seed,
    verify: async () => {
      verified = true;
    },
  });
  assert.equal(result.mode, "fast-forward");
  assert.equal(verified, true);
  const main = (await git(seed, "rev-parse", "origin/main")).stdout.trim();
  const develop = (await git(seed, "rev-parse", "origin/develop")).stdout.trim();
  assert.equal(develop, main);
});

test("creates a verified merge when both branches advanced", async () => {
  const { seed } = await fixture();
  await git(seed, "switch", "main");
  await writeFile(join(seed, "main.txt"), "released\n");
  await git(seed, "add", "main.txt");
  await git(seed, "commit", "-m", "release");
  await git(seed, "push", "origin", "main");
  await git(seed, "switch", "develop");
  await writeFile(join(seed, "develop.txt"), "next\n");
  await git(seed, "add", "develop.txt");
  await git(seed, "commit", "-m", "next");
  await git(seed, "push", "origin", "develop");
  const result = await syncBranches({ cwd: seed, verify: async () => {} });
  assert.equal(result.mode, "merge");
  const parents = (await git(seed, "show", "-s", "--format=%P", result.sha)).stdout
    .trim()
    .split(" ");
  assert.equal(parents.length, 2);
});

test("leaves remote develop unchanged when a merge conflicts", async () => {
  const { seed } = await fixture();
  await git(seed, "switch", "main");
  await writeFile(join(seed, "shared.txt"), "main\n");
  await git(seed, "commit", "-am", "main edit");
  await git(seed, "push", "origin", "main");
  await git(seed, "switch", "develop");
  await writeFile(join(seed, "shared.txt"), "develop\n");
  await git(seed, "commit", "-am", "develop edit");
  await git(seed, "push", "origin", "develop");
  const before = (await git(seed, "rev-parse", "origin/develop")).stdout.trim();
  let verified = false;
  await assert.rejects(
    syncBranches({
      cwd: seed,
      verify: async () => {
        verified = true;
      },
    }),
    /conflict/,
  );
  await git(seed, "fetch", "origin", "develop");
  const after = (await git(seed, "rev-parse", "origin/develop")).stdout.trim();
  assert.equal(after, before);
  assert.equal(verified, false);
});

test("refuses to synchronize when tracked files are modified", async () => {
  // The publish job installs wrangler on demand during the site deploy, which rewrites package.json
  // in the workspace this runs in. A bare git abort was hard to diagnose, so name the paths.
  const { seed } = await fixture();
  await git(seed, "switch", "main");
  await writeFile(join(seed, "shared.txt"), "main\n");
  await git(seed, "commit", "-am", "main edit");
  await git(seed, "push", "origin", "main");
  await git(seed, "switch", "--detach", "origin/main");
  await writeFile(join(seed, "shared.txt"), "dirtied by a previous step\n");
  await assert.rejects(
    syncBranches({ cwd: seed, verify: async () => {} }),
    /dirty working tree[\s\S]*shared\.txt/,
  );
});

test("untracked files do not block synchronization", async () => {
  const { seed } = await fixture();
  await git(seed, "switch", "main");
  await writeFile(join(seed, "shared.txt"), "main\n");
  await git(seed, "commit", "-am", "main edit");
  await git(seed, "push", "origin", "main");
  await git(seed, "switch", "--detach", "origin/main");
  await writeFile(join(seed, "notes.md"), "left behind by publication\n");
  const result = await syncBranches({ cwd: seed, verify: async () => {} });
  assert.equal(result.mode, "fast-forward");
});

test("defaultVerify installs Playwright Chromium before pnpm verify", async () => {
  const commands = [];
  await defaultVerify("/repo", async (cwd, args) => {
    commands.push([cwd, ...args]);
  });
  assert.deepEqual(commands, [
    ["/repo", "install", "--frozen-lockfile"],
    ["/repo", "--filter", "@lurkloot/extension", "exec", "playwright", "install", "chromium"],
    ["/repo", "verify"],
  ]);
});

test("defaultVerify includes command stdout when verification fails", async () => {
  const failure = Object.assign(new Error("Command failed: pnpm verify"), {
    stdout: "browserType.launch: Executable doesn't exist at /ms-playwright/chromium\n",
    stderr: "$ pnpm -r --if-present test\n",
  });
  await assert.rejects(
    () =>
      defaultVerify("/repo", async () => {
        throw failure;
      }),
    /Executable doesn't exist[\s\S]*pnpm -r --if-present test/,
  );
});

test("sync verification and the App credential run on separate runners", async () => {
  const yaml = await readFile(
    new URL("../../.github/workflows/release.yml", import.meta.url),
    "utf8",
  );
  const [verify, push] = yaml.split("\n  verify-sync:")[1].split("\n  sync:");
  assert.match(verify, /cli.mjs verify-sync/);
  assert.doesNotMatch(verify, /environment:|secrets\.|SYNC_TOKEN/);
  assert.match(push, /needs.verify-sync.outputs.identity/);
  assert.match(push, /environment: production/);
  assert.match(push, /cli.mjs push-verified-sync/);
  assert.doesNotMatch(push, /pnpm|npm install/);
});

test("a fresh runner pushes only the verified merge of the same two branches", async () => {
  const { seed, root, remote } = await fixture();
  for (const branch of ["main", "develop"]) {
    await git(seed, "switch", branch);
    await writeFile(join(seed, branch), branch);
    await git(seed, "add", branch);
    await git(seed, "commit", "-m", branch);
    await git(seed, "push", "origin", branch);
  }
  const before = (await git(seed, "rev-parse", "origin/develop")).stdout.trim();
  const result = await syncBranches({ cwd: seed, verifyOnly: true, verify: async () => {} });
  assert.match(result.identity, /^[a-f0-9]{40}:[a-f0-9]{40}:[a-f0-9]{40}$/);
  const cwd = join(root, "publisher");
  await git(root, "clone", "-b", "main", remote, cwd);
  assert.equal((await git(cwd, "rev-parse", "origin/develop")).stdout.trim(), before);
  for (const expectedIdentity of [
    "",
    "already-contained",
    ...result.identity.split(":").map((_, i) =>
      result.identity
        .split(":")
        .map((v, j) => (i === j ? "0".repeat(40) : v))
        .join(":"),
    ),
  ]) {
    await assert.rejects(syncBranches({ cwd, expectedIdentity }), /sync inputs changed/);
  }
  const pushed = await syncBranches({
    cwd,
    expectedIdentity: result.identity,
    verify: async () => assert.fail("must not run project code"),
  });
  assert.equal(pushed.mode, "merge");
  assert.equal((await git(cwd, "rev-parse", "origin/develop")).stdout.trim(), pushed.sha);
});

test("production uses the trusted default branch and checks out only a merged release or recovery main", async () => {
  const yaml = await readFile(
    new URL("../../.github/workflows/release.yml", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(yaml, /test "\$GITHUB_REF" = refs\/heads\/main/);
  assert.match(yaml, /\n  pull_request_target:\s+types: \[closed\]\s+branches: \[main\]/);
  assert.doesNotMatch(yaml, /\n  pull_request:/);
  const resolve = yaml.split("\n  resolve:\n")[1].split("\n  docker:\n")[0];
  assert.ok(resolve.includes("github.event.pull_request.merged &&"));
  assert.ok(resolve.includes("github.event.pull_request.merge_commit_sha &&"));
  assert.ok(resolve.includes("github.event.pull_request.head.repo.full_name == github.repository"));
  assert.ok(resolve.includes("startsWith(github.event.pull_request.head.ref, 'release/')"));
  assert.ok(
    resolve.includes(
      "github.event_name == 'workflow_dispatch' && 'main' || github.event.pull_request.merge_commit_sha",
    ),
  );
  assert.ok(resolve.includes('if [ "$EVENT_NAME" = pull_request_target ]; then'));
  const job = (name) => yaml.split(`\n  ${name}:\n`)[1].split(/\n  [\w-]+:\n/)[0];
  assert.ok(job("publish").includes("environment: production"));
  assert.ok(job("publish").includes("ref: ${{ needs.resolve.outputs.ref }}"));
  // Synchronization tooling comes from the trusted workflow commit, the default branch.
  assert.ok(job("sync").includes("environment: production"));
  for (const name of ["verify-sync", "sync"])
    assert.ok(job(name).includes("ref: ${{ github.sha }}"));
});

test("recovery skips promotion when the GitHub release is already stable", async () => {
  const yaml = await readFile(
    new URL("../../.github/workflows/release.yml", import.meta.url),
    "utf8",
  );
  assert.match(yaml, /gh release view "v\$VERSION" --json isPrerelease/);
  assert.match(yaml, /already the stable release/);
});

test("recovery leaves an already published immutable image tag in place", async () => {
  const yaml = await readFile(
    new URL("../../.github/workflows/release.yml", import.meta.url),
    "utf8",
  );
  assert.match(yaml, /already published; aliasing the published digest/);
});

test("candidate lookup does not persist the GitHub token in Docker credentials", async () => {
  const yaml = await readFile(
    new URL("../../.github/workflows/release.yml", import.meta.url),
    "utf8",
  );
  const resolveJob = yaml.slice(yaml.indexOf("  resolve:"), yaml.indexOf("\n  docker:"));
  assert.doesNotMatch(resolveJob, /docker\/login-action/);
  assert.match(resolveJob, /https:\/\/ghcr\.io\/token/);
  assert.match(resolveJob, /Docker-Content-Digest/i);
});

test("an already-contained sync rejects stale identities and accepts its own", async () => {
  const { seed: cwd } = await fixture();
  const { identity } = await syncBranches({ cwd, verifyOnly: true });
  const tip = (await git(cwd, "rev-parse", "origin/develop")).stdout.trim();
  assert.equal(identity, `already-contained:${tip}:${tip}`);
  await assert.rejects(syncBranches({ cwd, expectedIdentity: "stale" }), /sync inputs changed/);
  assert.equal((await syncBranches({ cwd, expectedIdentity: identity })).mode, "already-contained");
});

test("an already-contained sync detects movement of either branch without a push", async () => {
  const { seed: cwd } = await fixture();
  const before = await syncBranches({ cwd, verifyOnly: true });
  await git(cwd, "commit", "--allow-empty", "-m", "advance develop");
  await git(cwd, "push", "origin", "develop");
  await assert.rejects(
    syncBranches({ cwd, expectedIdentity: before.identity }),
    /sync inputs changed/,
  );
  const after = await syncBranches({ cwd, verifyOnly: true });
  assert.equal(after.mode, "already-contained");
  await git(cwd, "push", "origin", "develop:main");
  await assert.rejects(
    syncBranches({ cwd, expectedIdentity: after.identity }),
    /sync inputs changed/,
  );
});

test("the publisher reads candidate data only and checks the attested bytes before upload", async () => {
  const yaml = await readFile(
    new URL("../../.github/workflows/build-release-candidate.yml", import.meta.url),
    "utf8",
  );
  const publisher = yaml.split("\n  publish:\n")[1].split("\n  site:\n")[0];
  assert.doesNotMatch(
    publisher,
    /path: candidate|ref: \$\{\{ inputs\.ref \}\}|import\(['"]\.\/candidate/,
  );
  assert.match(publisher, /MANIFEST: \$\{\{ needs\.attest\.outputs\.manifest \}\}/);
  assert.match(publisher, /cmp - SHA256SUMS[\s\S]*sha256sum -c -[\s\S]*publish-candidate/);
  assert.match(yaml, /TARGET_URL="\$TARGET_URL#reviewed=\$MANIFEST,/);
});

test("stable publication takes the reviewed head from the merge and verifies the manifest", async () => {
  const yaml = await readFile(
    new URL("../../.github/workflows/release.yml", import.meta.url),
    "utf8",
  );
  assert.match(yaml, /reviewed-candidate --sha "\$\(git rev-parse HEAD\^2\)"/);
  assert.match(yaml, /\$REVIEWED_MANIFEST  release-assets\/SHA256SUMS[\s\S]*cmp - SHA256SUMS/);
  assert.match(yaml, /--sha "\$\(git rev-parse HEAD\^2\)" --manifest "\$REVIEWED_MANIFEST"/);
});

test("the approved publisher can restore the recorded image before making GitHub stable", async () => {
  const workflow = (name) =>
    readFile(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), "utf8");
  const candidate = await workflow("build-release-candidate");
  assert.match(
    candidate,
    /skopeo copy --all --preserve-digests "docker:\/\/\$IMAGE@\$DIGEST" dir:image-backup/,
  );
  assert.match(candidate, /backup: \$\{\{ steps.backup.outputs.artifact-id \}\}/);
  assert.match(candidate, /#reviewed=\$MANIFEST,\$\{IMAGE#sha256:\},\$BACKUP/);
  const release = await workflow("release");
  const beforePromotion = release.split("node scripts/release/cli.mjs promote-release")[0];
  assert.match(
    beforePromotion,
    /actions\/artifacts\/\$IMAGE_BACKUP\/zip[\s\S]*image-backup\/manifest.json" \| sha256sum -c -[\s\S]*skopeo copy --all --preserve-digests dir:image-backup[\s\S]*inspect "\$IMAGE@\$CANDIDATE_DIGEST"/,
  );
  assert.match(
    beforePromotion,
    /--merge "\$\(git rev-parse HEAD\)" --digest "\$CANDIDATE_DIGEST" --backup "\$IMAGE_BACKUP"/,
  );
});

test("the first Android release and its refresh take policy from main after the source merge", async () => {
  const workflow = (name) =>
    readFile(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), "utf8");
  const prepare = await workflow("prepare-release");
  const refresh = await workflow("release-candidate");
  const [preview, afterCut] = prepare.split("\n  cut:\n");
  const [cut, candidate] = afterCut.split("\n  candidate:\n");
  const base = "trusted_ref: ${{ github.event.pull_request.base.sha }}";
  const merged = "${{ github.event.pull_request.merge_commit_sha }}";
  // Only the source preview can see the pre-Android base. The generated PR
  // cannot exist until the commit supplying its initial policy is on main.
  assert.match(preview, /branches: \[main\]/);
  assert.ok(preview.includes(base));
  assert.match(
    cut,
    /github\.event\.action == 'closed' &&\s+github\.event\.pull_request\.merged &&/,
  );
  assert.ok(cut.includes(`ref: ${merged}`));
  assert.match(cut, /gh pr create --base main --head "release\/\$VERSION"/);
  assert.match(candidate, /needs: cut/);
  assert.ok(candidate.includes(`trusted_ref: ${merged}`));
  assert.match(refresh, /branches: \[main\]/);
  assert.ok(refresh.split("\n  preview:\n")[1].includes(base));
  for (const caller of [candidate, refresh]) assert.match(caller, /release_branch: true/);
});
