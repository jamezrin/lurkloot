import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { retryMacos } from "./retry-macos.mjs";
import { cliExecutableTargets } from "./pipeline.mjs";

function fixture() {
  const repository = "owner/project";
  const repo = { full_name: repository };
  const sha = "a".repeat(40);
  const run = {
    id: 123,
    path: ".github/workflows/prepare-release.yml",
    event: "pull_request_target",
    head_repository: repo,
    head_sha: "b".repeat(40),
    run_attempt: 1,
    conclusion: "failure",
    html_url: "https://github.com/owner/project/actions/runs/123",
  };
  const mac = {
    name: "preview / desktop / build (macos-arm64, macos-latest)",
    conclusion: "cancelled",
    labels: ["macos-latest"],
    runner_id: 0,
    steps: [],
    check_run_url: "https://api.github.com/repos/owner/project/check-runs/99",
  };
  const gate = { name: `preview / gate PR 42 at ${sha}`, conclusion: "failure" };
  const jobs = [mac, gate, { name: "publish", conclusion: "skipped" }];
  const annotation = {
    annotation_level: "failure",
    message: "The job was not acquired by Runner of type hosted even after multiple attempts",
  };
  const pr = {
    state: "open",
    base: { ref: "main" },
    head: { sha, repo },
    labels: [{ name: "release/major" }],
  };
  const status = {
    context: "release candidate / ready",
    state: "failure",
    target_url: run.html_url,
  };
  const requests = [];
  const waits = [];
  const client = {
    repository,
    repoPath: (path) => path,
    async request(path, options) {
      if (options) {
        requests.push([path, options.method]);
        return;
      }
      switch (path) {
        case "/actions/runs/123/jobs?per_page=100":
          return { jobs, total_count: jobs.length };
        case "/check-runs/99/annotations":
          return [annotation];
        case "/actions/runs/123":
          return { ...run, status: "completed" };
        case "/pulls/42":
          return pr;
        case `/commits/${sha}/status`:
          return { statuses: [status] };
        default:
          throw Error(path);
      }
    },
  };
  return {
    run,
    pr,
    jobs,
    mac,
    gate,
    annotation,
    status,
    requests,
    waits,
    retry: () => retryMacos(client, run, (ms) => waits.push(ms)),
  };
}

test("retry only failed jobs after the cooldown, using the candidate head rather than the base", async () => {
  for (const attempt of [1, 2]) {
    const f = fixture();
    f.run.run_attempt = attempt;
    if (attempt === 2) f.gate.name = f.gate.name.replace("preview", "candidate");
    assert.equal(await f.retry(), true);
    assert.deepEqual(f.waits, [attempt * 60000]);
    assert.deepEqual(f.requests, [["/actions/runs/123/rerun-failed-jobs", "POST"]]);
  }
});

test("ordinary same-repo desktop PRs can retry a cancelled Mac allocation without a gate", async () => {
  const f = fixture();
  Object.assign(f.run, {
    path: ".github/workflows/build-desktop-installers.yml",
    event: "pull_request",
    pull_requests: [{ number: 42 }],
    head_sha: f.pr.head.sha,
    conclusion: "cancelled",
  });
  f.jobs.splice(1, 1);
  assert.equal(await f.retry(), true);
});

test("do not replay unrelated failures, stale releases, forks or exhausted attempts", async () => {
  for (const change of [
    (f) => (f.run.run_attempt = 3),
    (f) => (f.run.head_repository = { full_name: "fork/project" }),
    (f) => (f.run.path = ".github/workflows/release.yml"),
    (f) => (f.mac.runner_id = 21),
    (f) => (f.mac.labels = ["ubuntu-latest"]),
    (f) => (f.annotation.message = "Cancelled by user"),
    (f) => f.jobs.push({ ...f.mac, conclusion: "failure", runner_id: 33 }),
    (f) => f.jobs.shift(),
    (f) => (f.gate.name = "preview / gate"),
    (f) => (f.pr.state = "closed"),
    (f) => (f.pr.labels = []),
    (f) => (f.pr.head.sha = "c".repeat(40)),
    (f) => (f.status.target_url = "newer run"),
    (f) => (f.status.state = "success"),
  ]) {
    const f = fixture();
    change(f);
    assert.equal(await f.retry(), false, String(change));
    assert.deepEqual(f.requests, []);
  }
});

const workflow = (name) =>
  readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), "utf8");

test("each CLI target has exactly one producer with and without Mac sidecar reuse", () => {
  const cli = workflow("build-cli-executables");
  const desktop = workflow("build-desktop-installers");
  const candidate = workflow("build-release-candidate");
  const [shared, standalone] = [...cli.matchAll(/'(\["linux-x64".*?\])'/g)].map((m) =>
    JSON.parse(m[1]),
  );
  const macs = [...desktop.matchAll(/- target: (macos-\S+)/g)].map((m) => m[1]);
  const all = cliExecutableTargets.map((t) => t.id).sort();
  assert.deepEqual(standalone.sort(), all);
  assert.deepEqual([...shared, ...macs].sort(), all);
  for (const yaml of [cli, desktop]) {
    assert.match(yaml, /github.base_ref != 'main'/);
    assert.match(yaml, /github.event_name != 'pull_request'/);
    for (const label of ["patch", "minor", "major"]) assert.ok(yaml.includes(`'release/${label}'`));
  }
  assert.match(candidate, /cli_prefix: .*macos_in_desktop.*candidate-cli-/);
  assert.match(candidate, /macos_in_desktop: .*needs.verify.outputs.macos_in_desktop/);
  assert.match(
    desktop,
    /build:executable --archive[^]*smokeExecutable.mjs[^]*sidecar --skip-build/,
  );
  assert.match(desktop, /name: \$\{\{ inputs.cli_prefix \}\}-\$\{\{ matrix.target \}\}/);
  assert.doesNotMatch(desktop, /^  smoke-macos:/m);
  assert.match(desktop, /smokeMacos.mjs --dmg/);
});

test("the privileged retry workflow only checks out its own default-branch policy", () => {
  const yaml = workflow("retry-macos");
  assert.match(yaml, /ref: \$\{\{ github.sha \}\}/);
  assert.doesNotMatch(yaml, /download-artifact|actions\/cache|head_sha|pull_request_target:/);
  assert.match(
    workflow("build-release-candidate"),
    /name: gate PR \$\{\{ inputs.pr_number \}\} at \$\{\{ inputs.ref \}\}/,
  );
});
