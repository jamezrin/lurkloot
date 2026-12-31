import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { candidateStatusContext } from "./checks.mjs";
import { GitHubClient, prereleaseTags } from "./github.mjs";
import { isMainModule } from "./main-module.mjs";
import { recognizedReleaseLabels, releasePolicy } from "./pipeline.mjs";

const builds = new Set([
  ".github/workflows/build-cli-executables.yml",
  ".github/workflows/build-desktop-installers.yml",
  ".github/workflows/build-desktop.yml",
]);
const candidates = new Set([
  ".github/workflows/prepare-release.yml",
  ".github/workflows/release-candidate.yml",
]);
const macRunners = new Set(["macos-latest", "macos-15-intel"]);
const allocationFailure =
  "The job was not acquired by Runner of type hosted even after multiple attempts";

// Re-run failed jobs only when every failure is explained by missing hosted Macs.
// The candidate gate also fails by design when a build never starts.
export async function retryMacos(client, run, wait = delay) {
  const candidate = run.event === "pull_request_target" && candidates.has(run.path);
  if (!candidate && !(run.event === "pull_request" && builds.has(run.path))) return false;
  if (
    run.head_repository?.full_name !== client.repository
    || ![1, 2].includes(run.run_attempt)
    || !["failure", "cancelled"].includes(run.conclusion)
  )
    return false;

  const get = (path) => client.request(client.repoPath(path));
  const path = `/actions/runs/${run.id}`;
  const { jobs, total_count } = await get(`${path}/jobs?per_page=100`);
  if (jobs.length !== total_count) return false;
  let missing = 0;
  let gate;
  for (const job of jobs) {
    if (["success", "skipped"].includes(job.conclusion)) continue;
    const match = job.name.match(
      /^(?:preview|candidate) \/ gate PR (\d+) at ([a-f0-9]{40}) for (release\/\w+) v(\d+\.\d+\.\d+)$/,
    );
    if (candidate && match && job.conclusion === "failure" && !gate) {
      gate = match;
      continue;
    }
    if (
      !["cancelled", "failure"].includes(job.conclusion)
      || job.runner_id
      || !job.labels?.some((label) => macRunners.has(label))
      || job.steps?.some((step) => step.started_at)
    )
      return false;
    const check = job.check_run_url?.match(/\/check-runs\/(\d+)$/);
    if (!check) return false;
    const annotations = await get(`/check-runs/${check[1]}/annotations`);
    if (
      !annotations.some(
        (a) => a.annotation_level === "failure" && a.message.includes(allocationFailure),
      )
    )
      return false;
    missing++;
  }
  if (!missing || (candidate && !gate)) return false;
  // A release cut runs on the merged source PR but builds the generated PR.
  // Read the candidate identity from its gate in both cases.
  const number = candidate ? Number(gate[1]) : run.pull_requests?.[0]?.number;
  const sha = candidate ? gate[2] : run.head_sha;
  if (!number) return false;
  await wait(run.run_attempt * 60000);
  const current = await get(path);
  if (current.status !== "completed" || current.run_attempt !== run.run_attempt) return false;
  if (candidate) {
    // A parallel stable release can invalidate the version even on an unchanged PR.
    const refs = await get("/git/matching-refs/tags/");
    const policy = releasePolicy({
      labels: [gate[3]],
      head: "candidate-source",
      tags: refs.map(({ ref }) => ref.slice("refs/tags/".length)),
      exclude: await prereleaseTags({ client }),
    });
    if (policy.version !== gate[4]) return false;
    const { statuses } = await get(`/commits/${sha}/status`);
    const status = statuses.find((s) => s.context === candidateStatusContext);
    if (status?.state !== "failure" || status.target_url !== run.html_url) return false;
  }
  // Check the head last. GitHub's rerun endpoint has no SHA precondition, so a
  // push between this read and the POST can still start a superseded attempt.
  const pr = await get(`/pulls/${number}`);
  if (pr.state !== "open" || pr.head.sha !== sha || pr.head.repo?.full_name !== client.repository)
    return false;
  if (candidate) {
    const labels = pr.labels.filter((l) => recognizedReleaseLabels.includes(l.name));
    if (pr.base.ref !== "main" || labels.length !== 1 || labels[0].name !== gate[3]) return false;
  }
  await client.request(client.repoPath(`${path}/rerun-failed-jobs`), { method: "POST" });
  return true;
}

if (isMainModule(import.meta.url)) {
  const { workflow_run: run } = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, "utf8"));
  const client = new GitHubClient({
    repository: process.env.GITHUB_REPOSITORY,
    token: process.env.GITHUB_TOKEN,
  });
  console.log(
    (await retryMacos(client, run))
      ? "Requested a retry for the failed jobs."
      : "No eligible allocation failure.",
  );
}
