import assert from "node:assert/strict";
import test from "node:test";
import { retryMacos } from "./retry-macos.mjs";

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
  const intel = {
    ...mac,
    name: "preview / desktop / build (macos-x64, macos-15-intel)",
    labels: ["macos-15-intel"],
    check_run_url: "https://api.github.com/repos/owner/project/check-runs/100",
  };
  const gate = {
    name: `preview / gate PR 42 at ${sha} for release/major v2.0.0`,
    conclusion: "failure",
  };
  const jobs = [mac, gate, { name: "publish", conclusion: "skipped" }];
  const annotation = {
    annotation_level: "failure",
    message: "The job was not acquired by Runner of type hosted even after multiple attempts",
  };
  const intelAnnotation = { ...annotation };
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
  const tags = ["v1.5.0", "v2.0.0"];
  const client = {
    releases: async () => [{ tag_name: "v2.0.0", prerelease: true }],
    repository,
    repoPath: (path) => path,
    async request(path, options) {
      if (options) {
        requests.push([path, options.method]);
        return;
      }
      switch (path) {
        case "/git/matching-refs/tags/":
          return tags.map((tag) => ({ ref: `refs/tags/${tag}` }));
        case "/actions/runs/123/jobs?per_page=100":
          return { jobs, total_count: jobs.length };
        case "/check-runs/100/annotations":
          return [intelAnnotation];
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
    tags,
    pr,
    jobs,
    mac,
    intel,
    gate,
    annotation,
    intelAnnotation,
    status,
    requests,
    waits,
    retry: (duringDelay) =>
      retryMacos(client, run, (ms) => {
        waits.push(ms);
        return duringDelay?.();
      }),
  };
}

test("retry only failed jobs after the cooldown, using the candidate head recorded by the gate", async () => {
  for (const attempt of [1, 2]) {
    const f = fixture();
    f.run.run_attempt = attempt;
    if (attempt === 2) f.gate.name = f.gate.name.replace("preview", "candidate");
    const cooldown = Promise.withResolvers();
    const retry = f.retry(() => cooldown.promise);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(f.requests, []);
    cooldown.resolve();
    assert.equal(await retry, true);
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
    (f) => (f.pr.labels = [{ name: "release/patch" }]),
    (f) => f.pr.labels.push({ name: "release/minor" }),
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

test("a push during the retry cooldown supersedes the failed head", async () => {
  const f = fixture();
  const retried = await f.retry(() => {
    f.pr.head.sha = "d".repeat(40);
  });
  assert.equal(retried, false);
  assert.deepEqual(f.waits, [60000]);
  assert.deepEqual(f.requests, []);
});

test("a parallel minor release invalidates the previously selected patch retry", async () => {
  const f = fixture();
  f.pr.labels = [{ name: "release/patch" }];
  f.gate.name = f.gate.name.replace("release/major v2.0.0", "release/patch v1.5.1");
  const retried = await f.retry(() => f.tags.push("v1.6.0"));
  assert.equal(retried, false);
  assert.deepEqual(f.requests, []);
});

test("retry Intel allocation failures alone or alongside ARM64 with one request", async () => {
  for (const both of [false, true]) {
    const f = fixture();
    if (!both) f.jobs.shift();
    f.jobs.push(f.intel);
    assert.equal(await f.retry(), true);
    assert.deepEqual(f.requests, [["/actions/runs/123/rerun-failed-jobs", "POST"]]);
  }
});

test("an ARM64 allocation failure cannot mask a manual Intel cancellation", async () => {
  const f = fixture();
  f.jobs.push(f.intel);
  f.intelAnnotation.message = "Cancelled by user";
  assert.equal(await f.retry(), false);
  assert.deepEqual(f.requests, []);
});
