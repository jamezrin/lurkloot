import { createHash } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import {
  GitHubClient,
  reconcilePrerelease,
  prereleaseTags,
  promotePrerelease,
  setCandidateStatuses,
  setCommitStatus,
  upsertComment,
} from "./github.mjs";
import { reviewedDigests, assertReviewedCandidate } from "./reviewed.mjs";
import { candidateMarker, expectedReleaseAssets } from "./pipeline.mjs";

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
    async text() {
      return body === undefined ? "" : JSON.stringify(body);
    },
  };
}

function recordingFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const method = init.method ?? "GET";
    const path = new URL(url).pathname;
    calls.push({ method, path, init });
    const key = `${method} ${path}`;
    const result = routes[key];
    if (!result) throw new Error(`unexpected request ${key}`);
    return typeof result === "function" ? result({ url, init, calls }) : result;
  };
  return { calls, fetchImpl };
}

test("uploads the signed Android bytes with the APK media type", async () => {
  const routes = recordingFetch({
    "POST /repos/jamezrin/lurkloot/releases/12/assets": response(201, {}),
  });
  const client = new GitHubClient({
    repository: "jamezrin/lurkloot",
    token: "token",
    fetchImpl: routes.fetchImpl,
  });
  const bytes = Buffer.from("signed APK");
  await client.uploadAsset(
    "https://uploads.github.com/repos/jamezrin/lurkloot/releases/12/assets",
    {
      name: "lurkloot-android-1.6.0.apk",
      bytes,
    },
  );
  assert.equal(
    routes.calls[0].init.headers["content-type"],
    "application/vnd.android.package-archive",
  );
  assert.equal(routes.calls[0].init.body, bytes);
});

test("creates a missing owned candidate prerelease", async () => {
  const routes = recordingFetch({
    "GET /repos/jamezrin/lurkloot/git/ref/tags/v1.6.0": response(404, { message: "Not Found" }),
    "GET /repos/jamezrin/lurkloot/releases/tags/v1.6.0": response(404, { message: "Not Found" }),
    "POST /repos/jamezrin/lurkloot/releases": response(201, {
      id: 12,
      upload_url:
        "https://uploads.github.com/repos/jamezrin/lurkloot/releases/12/assets{?name,label}",
      assets: [],
    }),
    "POST /repos/jamezrin/lurkloot/releases/12/assets": response(201, {}),
  });
  const client = new GitHubClient({
    repository: "jamezrin/lurkloot",
    token: "token",
    fetchImpl: routes.fetchImpl,
  });
  await reconcilePrerelease({
    client,
    pr: 132,
    version: "1.6.0",
    sha: "abc123",
    notes: "## New\n- Candidate",
    assets: [{ name: "lurkloot.zip", bytes: Buffer.from("zip") }],
  });
  assert.deepEqual(
    routes.calls.map(({ method, path }) => `${method} ${path}`),
    [
      "GET /repos/jamezrin/lurkloot/git/ref/tags/v1.6.0",
      "GET /repos/jamezrin/lurkloot/releases/tags/v1.6.0",
      "POST /repos/jamezrin/lurkloot/releases",
      "POST /repos/jamezrin/lurkloot/releases/12/assets",
    ],
  );
  const creation = routes.calls.find(
    ({ method, path }) => method === "POST" && path.endsWith("/releases"),
  );
  assert.equal(JSON.parse(creation.init.body).target_commitish, "abc123");
});

test("recovers an exact-SHA candidate tag left without a release", async () => {
  const routes = recordingFetch({
    "GET /repos/jamezrin/lurkloot/git/ref/tags/v1.6.0": response(200, {
      object: { sha: "abc123" },
    }),
    "GET /repos/jamezrin/lurkloot/releases/tags/v1.6.0": response(404, { message: "Not Found" }),
    "POST /repos/jamezrin/lurkloot/releases": response(201, {
      id: 12,
      upload_url:
        "https://uploads.github.com/repos/jamezrin/lurkloot/releases/12/assets{?name,label}",
      assets: [],
    }),
  });
  const client = new GitHubClient({
    repository: "jamezrin/lurkloot",
    token: "token",
    fetchImpl: routes.fetchImpl,
  });
  await reconcilePrerelease({
    client,
    pr: 132,
    version: "1.6.0",
    sha: "abc123",
    notes: "notes",
    assets: [],
  });
  assert.equal(
    routes.calls.some(({ path }) => path.endsWith("/git/refs")),
    false,
  );
});

test("refuses an orphan candidate tag at another SHA", async () => {
  const routes = recordingFetch({
    "GET /repos/jamezrin/lurkloot/git/ref/tags/v1.6.0": response(200, {
      object: { sha: "foreign" },
    }),
    "GET /repos/jamezrin/lurkloot/releases/tags/v1.6.0": response(404, { message: "Not Found" }),
  });
  const client = new GitHubClient({
    repository: "jamezrin/lurkloot",
    token: "token",
    fetchImpl: routes.fetchImpl,
  });
  await assert.rejects(
    reconcilePrerelease({
      client,
      pr: 132,
      version: "1.6.0",
      sha: "abc123",
      notes: "notes",
      assets: [],
    }),
    /another commit/,
  );
});

test("writes the candidate gate status to the requested commit", async () => {
  const routes = recordingFetch({
    "POST /repos/jamezrin/lurkloot/statuses/abc123": response(201, {}),
  });
  const client = new GitHubClient({
    repository: "jamezrin/lurkloot",
    token: "token",
    fetchImpl: routes.fetchImpl,
  });
  await setCommitStatus({
    client,
    sha: "abc123",
    state: "success",
    targetUrl: "https://example.test/run",
  });
  const body = JSON.parse(routes.calls[0].init.body);
  assert.deepEqual(body, {
    state: "success",
    context: "release candidate / ready",
    description: "Release candidate is ready",
    target_url: "https://example.test/run",
  });
});

test("writes every required context for a generated release pull request", async () => {
  const routes = recordingFetch({
    "POST /repos/jamezrin/lurkloot/statuses/abc123": response(201, {}),
  });
  const client = new GitHubClient({
    repository: "jamezrin/lurkloot",
    token: "token",
    fetchImpl: routes.fetchImpl,
  });
  await setCandidateStatuses({ client, sha: "abc123", state: "pending" });
  assert.deepEqual(
    routes.calls.map(({ init }) => JSON.parse(init.body).context),
    [
      "verify",
      "extension / build",
      "docker / build (linux/amd64, ubuntu-latest, amd64)",
      "docker / build (linux/arm64, ubuntu-24.04-arm, arm64)",
      "release candidate / ready",
    ],
  );
});

test("moves only an owned prerelease candidate", async () => {
  const marker = candidateMarker({ pr: 132, version: "1.6.0", head: "release/1.6.0" });
  const routes = recordingFetch({
    "GET /repos/jamezrin/lurkloot/git/ref/tags/v1.6.0": response(200, { object: { sha: "old" } }),
    "GET /repos/jamezrin/lurkloot/releases/tags/v1.6.0": response(200, {
      id: 12,
      prerelease: true,
      body: marker,
      upload_url:
        "https://uploads.github.com/repos/jamezrin/lurkloot/releases/12/assets{?name,label}",
      assets: [],
    }),
    "PATCH /repos/jamezrin/lurkloot/git/refs/tags/v1.6.0": response(200, {}),
    "PATCH /repos/jamezrin/lurkloot/releases/12": response(200, {
      id: 12,
      upload_url:
        "https://uploads.github.com/repos/jamezrin/lurkloot/releases/12/assets{?name,label}",
      assets: [],
    }),
  });
  const client = new GitHubClient({
    repository: "jamezrin/lurkloot",
    token: "token",
    fetchImpl: routes.fetchImpl,
  });
  await reconcilePrerelease({
    client,
    pr: 132,
    version: "1.6.0",
    sha: "new",
    notes: "notes",
    assets: [],
  });
  assert.equal(
    routes.calls.some(
      ({ method, path }) =>
        method === "PATCH" && path === "/repos/jamezrin/lurkloot/git/refs/tags/v1.6.0",
    ),
    true,
  );
  const update = routes.calls.find(
    ({ method, path }) => method === "PATCH" && path.endsWith("/releases/12"),
  );
  assert.equal("target_commitish" in JSON.parse(update.init.body), false);
});

test("refuses stable or foreign candidate releases", async () => {
  for (const release of [
    { id: 12, prerelease: false, body: "" },
    {
      id: 12,
      prerelease: true,
      body: candidateMarker({ pr: 999, version: "1.7.0", head: "release/1.7.0" }),
    },
  ]) {
    const routes = recordingFetch({
      "GET /repos/jamezrin/lurkloot/git/ref/tags/v1.6.0": response(200, { object: { sha: "old" } }),
      "GET /repos/jamezrin/lurkloot/releases/tags/v1.6.0": response(200, release),
    });
    const client = new GitHubClient({
      repository: "jamezrin/lurkloot",
      token: "token",
      fetchImpl: routes.fetchImpl,
    });
    await assert.rejects(
      reconcilePrerelease({ client, pr: 132, version: "1.6.0", sha: "new", notes: "", assets: [] }),
      /refusing to modify/,
    );
  }
});

test("updates one sticky release status comment", async () => {
  const routes = recordingFetch({
    "GET /repos/jamezrin/lurkloot/issues/132/comments": response(200, [
      { id: 7, body: "<!-- lurkloot-release-status -->\nold" },
    ]),
    "PATCH /repos/jamezrin/lurkloot/issues/comments/7": response(200, {}),
  });
  const client = new GitHubClient({
    repository: "jamezrin/lurkloot",
    token: "token",
    fetchImpl: routes.fetchImpl,
  });
  await upsertComment({ client, pr: 132, body: "ready" });
  assert.equal(routes.calls.at(-1).method, "PATCH");
});

const hash = (value) => createHash("sha256").update(value).digest("hex");
const files = expectedReleaseAssets("1.6.0")
  .filter((name) => name !== "SHA256SUMS")
  .sort();
const reviewed = {
  sha: "a".repeat(40),
  merge: "b".repeat(40),
  digest: `sha256:${hash("image")}`,
  backup: "123",
  version: "1.6.0",
  manifest: hash(files.map((name) => `${hash(name)}  ${name}\n`).join("")),
};
const reviewedAssets = [
  ...files.map((name) => ({ name, digest: `sha256:${hash(name)}` })),
  { name: "SHA256SUMS", digest: `sha256:${reviewed.manifest}` },
];

test("the latest ready status on the merged head must bind both digests", async () => {
  const image = hash("image");
  const ready = {
    context: "release candidate / ready",
    state: "success",
    creator: { login: "github-actions[bot]" },
    target_url: `https://github.com/jamezrin/lurkloot/actions/runs/42#reviewed=${reviewed.manifest},${image},123`,
  };
  const statuses = [ready];
  const routes = recordingFetch({
    "GET /repos/jamezrin/lurkloot/releases/tags/v1.6.0": response(200, { prerelease: true }),
    [`GET /repos/jamezrin/lurkloot/commits/${reviewed.sha}/statuses`]: response(200, statuses),
  });
  const client = new GitHubClient({
    repository: "jamezrin/lurkloot",
    token: "t",
    fetchImpl: routes.fetchImpl,
  });
  assert.deepEqual(await reviewedDigests(client, reviewed), {
    manifest: reviewed.manifest,
    digest: `sha256:${image}`,
    backup: "123",
  });
  for (const change of [
    { state: "pending" },
    { target_url: "https://github.com/" },
    { target_url: ready.target_url.replace(/,123$/, ",invalid") },
    { creator: { login: "other" } },
  ]) {
    statuses.unshift({ ...ready, ...change });
    await assert.rejects(reviewedDigests(client, reviewed), /no successful reviewed candidate/);
    statuses.shift();
  }
});

test("rejects a moved tag or substituted APK and manifest before promotion", () => {
  const pr = 132;
  const version = "1.6.0";
  const release = {
    prerelease: true,
    body: candidateMarker({ pr, version, head: "release/1.6.0" }),
    assets: reviewedAssets,
  };
  const args = { ...reviewed, pr, version, release, ref: { object: { sha: reviewed.sha } } };
  assert.throws(
    () => assertReviewedCandidate({ ...args, ref: { object: { sha: "b".repeat(40) } } }),
    /candidate tag/,
  );
  for (const name of ["lurkloot-android-1.6.0.apk", "SHA256SUMS"]) {
    const assets = reviewedAssets.map((asset) =>
      asset.name === name ? { name, digest: `sha256:${hash("replacement")}` } : asset,
    );
    assert.throws(
      () => assertReviewedCandidate({ ...args, release: { ...release, assets } }),
      /manifest changed|differ from reviewed/,
    );
  }
});

test("promotes the owned candidate in place without touching its tag", async () => {
  const marker = candidateMarker({ pr: 132, version: "1.6.0", head: "release/1.6.0" });
  const routes = recordingFetch({
    [`POST /repos/jamezrin/lurkloot/statuses/${reviewed.merge}`]: response(201, {}),
    "GET /repos/jamezrin/lurkloot/git/ref/tags/v1.6.0": response(200, {
      object: { sha: reviewed.sha },
    }),
    "GET /repos/jamezrin/lurkloot/releases/tags/v1.6.0": response(200, {
      id: 12,
      prerelease: true,
      body: marker,
      assets: reviewedAssets,
    }),
    "PATCH /repos/jamezrin/lurkloot/releases/12": response(200, { id: 12, prerelease: false }),
  });
  const client = new GitHubClient({
    repository: "jamezrin/lurkloot",
    token: "token",
    fetchImpl: routes.fetchImpl,
  });
  const result = await promotePrerelease({
    ...reviewed,
    client,
    pr: 132,
    version: "1.6.0",
    notes: "notes",
  });
  assert.equal(result.promoted, true);
  assert.deepEqual(
    routes.calls.slice(-2).map((call) => call.method),
    ["POST", "PATCH"],
  );
  const saved = JSON.parse(routes.calls.at(-2).init.body);
  const recovery = recordingFetch({
    "GET /repos/jamezrin/lurkloot/releases/tags/v1.6.0": response(200, { prerelease: false }),
    [`GET /repos/jamezrin/lurkloot/commits/${reviewed.merge}/statuses`]: response(200, [
      { ...saved, creator: { login: "github-actions[bot]" } },
    ]),
  });
  const stable = new GitHubClient({
    repository: "jamezrin/lurkloot",
    token: "t",
    fetchImpl: recovery.fetchImpl,
  });
  // No candidate head status is available after its failed rerun.
  const { manifest, digest, backup } = reviewed;
  assert.deepEqual(await reviewedDigests(stable, reviewed), { manifest, digest, backup });
  const patch = JSON.parse(routes.calls.find(({ method }) => method === "PATCH").init.body);
  assert.equal(patch.prerelease, false);
  assert.equal(patch.make_latest, "true");
  assert.ok(
    !routes.calls.some(({ path }) => path.includes("/git/refs")),
    "promotion must not move the tag",
  );
});

test("promoting an already promoted release is a no-op", async () => {
  const marker = candidateMarker({ pr: 132, version: "1.6.0", head: "release/1.6.0" });
  const routes = recordingFetch({
    "GET /repos/jamezrin/lurkloot/releases/tags/v1.6.0": response(200, {
      id: 12,
      prerelease: false,
      body: marker,
    }),
  });
  const client = new GitHubClient({
    repository: "jamezrin/lurkloot",
    token: "token",
    fetchImpl: routes.fetchImpl,
  });
  const result = await promotePrerelease({ client, pr: 132, version: "1.6.0", notes: "notes" });
  assert.equal(result.promoted, false);
  assert.ok(!routes.calls.some(({ method }) => method === "PATCH"));
});

test("promoting an already stable release without a candidate marker is a no-op", async () => {
  const routes = recordingFetch({
    "GET /repos/jamezrin/lurkloot/releases/tags/v1.6.0": response(200, {
      id: 12,
      prerelease: false,
      body: "## Fixed\n- A bug.\n",
    }),
  });
  const client = new GitHubClient({
    repository: "jamezrin/lurkloot",
    token: "token",
    fetchImpl: routes.fetchImpl,
  });
  const result = await promotePrerelease({ client, pr: 132, version: "1.6.0", notes: "notes" });
  assert.equal(result.promoted, false);
  assert.ok(!routes.calls.some(({ method }) => method === "PATCH"));
});

test("refuses to promote a release belonging to another release branch", async () => {
  const marker = candidateMarker({ pr: 999, version: "1.7.0", head: "release/1.7.0" });
  const routes = recordingFetch({
    "GET /repos/jamezrin/lurkloot/releases/tags/v1.6.0": response(200, {
      id: 12,
      prerelease: false,
      body: marker,
    }),
  });
  const client = new GitHubClient({
    repository: "jamezrin/lurkloot",
    token: "token",
    fetchImpl: routes.fetchImpl,
  });
  await assert.rejects(
    () => promotePrerelease({ client, pr: 132, version: "1.6.0", notes: "notes" }),
    /does not belong to release\/1\.6\.0/,
  );
});

test("refuses to promote a version that never had a candidate", async () => {
  const routes = recordingFetch({
    "GET /repos/jamezrin/lurkloot/releases/tags/v1.6.0": response(404, { message: "Not Found" }),
  });
  const client = new GitHubClient({
    repository: "jamezrin/lurkloot",
    token: "token",
    fetchImpl: routes.fetchImpl,
  });
  await assert.rejects(
    () => promotePrerelease({ client, pr: 132, version: "1.6.0", notes: "notes" }),
    /no candidate release exists/,
  );
});

test("a promoted release cannot be reopened by a later candidate build", async () => {
  const marker = candidateMarker({ pr: 132, version: "1.6.0", head: "release/1.6.0" });
  const routes = recordingFetch({
    "GET /repos/jamezrin/lurkloot/git/ref/tags/v1.6.0": response(200, { object: { sha: "abc" } }),
    "GET /repos/jamezrin/lurkloot/releases/tags/v1.6.0": response(200, {
      id: 12,
      prerelease: false,
      body: marker,
    }),
  });
  const client = new GitHubClient({
    repository: "jamezrin/lurkloot",
    token: "token",
    fetchImpl: routes.fetchImpl,
  });
  await assert.rejects(
    () =>
      reconcilePrerelease({
        client,
        pr: 132,
        version: "1.6.0",
        sha: "abc",
        notes: "n",
        assets: [],
      }),
    /already promoted/,
  );
});

test("prerelease tags list only unpromoted candidates", async () => {
  const routes = recordingFetch({
    "GET /repos/jamezrin/lurkloot/releases": response(200, [
      { tag_name: "v1.6.0", prerelease: true },
      { tag_name: "v1.5.0", prerelease: false },
      { tag_name: "v1.4.0", prerelease: false },
    ]),
  });
  const client = new GitHubClient({
    repository: "jamezrin/lurkloot",
    token: "token",
    fetchImpl: routes.fetchImpl,
  });
  assert.deepEqual(await prereleaseTags({ client }), ["v1.6.0"]);
});

test("the candidate and the promoted release carry the same title", async () => {
  const marker = candidateMarker({ pr: 132, version: "1.6.0", head: "release/1.6.0" });
  const create = recordingFetch({
    "GET /repos/jamezrin/lurkloot/git/ref/tags/v1.6.0": response(404, { message: "Not Found" }),
    "GET /repos/jamezrin/lurkloot/releases/tags/v1.6.0": response(404, { message: "Not Found" }),
    "POST /repos/jamezrin/lurkloot/releases": response(201, {
      id: 12,
      upload_url: "https://uploads/{?name,label}",
      assets: [],
    }),
  });
  const client = new GitHubClient({
    repository: "jamezrin/lurkloot",
    token: "t",
    fetchImpl: create.fetchImpl,
  });
  await reconcilePrerelease({
    client,
    pr: 132,
    version: "1.6.0",
    sha: "abc",
    notes: "n",
    assets: [],
  });
  const created = JSON.parse(create.calls.find(({ method }) => method === "POST").init.body);

  const promote = recordingFetch({
    [`POST /repos/jamezrin/lurkloot/statuses/${reviewed.merge}`]: response(201, {}),
    "GET /repos/jamezrin/lurkloot/git/ref/tags/v1.6.0": response(200, {
      object: { sha: reviewed.sha },
    }),
    "GET /repos/jamezrin/lurkloot/releases/tags/v1.6.0": response(200, {
      id: 12,
      prerelease: true,
      body: marker,
      assets: reviewedAssets,
    }),
    "PATCH /repos/jamezrin/lurkloot/releases/12": response(200, { id: 12 }),
  });
  const client2 = new GitHubClient({
    repository: "jamezrin/lurkloot",
    token: "t",
    fetchImpl: promote.fetchImpl,
  });
  await promotePrerelease({ ...reviewed, client: client2, pr: 132, version: "1.6.0", notes: "n" });
  const promoted = JSON.parse(promote.calls.find(({ method }) => method === "PATCH").init.body);

  assert.equal(created.name, "v1.6.0");
  assert.equal(created.name, promoted.name);
});

test("the generated release pull request may take over its source pull request's candidate", async () => {
  // Merge-first has two legitimate publishers for one candidate: the labelled source pull request
  // at label time, then the generated release pull request after the cut. Ownership is scoped to
  // the release branch, which both agree on, not to whichever pull request published first.
  const marker = candidateMarker({ pr: 156, version: "1.6.0", head: "release/1.6.0" });
  const routes = recordingFetch({
    "GET /repos/jamezrin/lurkloot/git/ref/tags/v1.6.0": response(200, { object: { sha: "abc" } }),
    "GET /repos/jamezrin/lurkloot/releases/tags/v1.6.0": response(200, {
      id: 12,
      prerelease: true,
      body: marker,
      assets: [],
    }),
    "PATCH /repos/jamezrin/lurkloot/releases/12": response(200, {
      id: 12,
      assets: [],
      upload_url: "https://uploads/{?name,label}",
    }),
  });
  const client = new GitHubClient({
    repository: "jamezrin/lurkloot",
    token: "t",
    fetchImpl: routes.fetchImpl,
  });
  await reconcilePrerelease({
    client,
    pr: 157,
    version: "1.6.0",
    sha: "abc",
    notes: "n",
    assets: [],
  });
  assert.ok(routes.calls.some(({ method }) => method === "PATCH"));
});

test("the generated release pull request cannot promote its source pull request's candidate", async () => {
  const marker = candidateMarker({ pr: 156, version: "1.6.0", head: "release/1.6.0" });
  const routes = recordingFetch({
    [`POST /repos/jamezrin/lurkloot/statuses/${reviewed.merge}`]: response(201, {}),
    "GET /repos/jamezrin/lurkloot/git/ref/tags/v1.6.0": response(200, {
      object: { sha: reviewed.sha },
    }),
    "GET /repos/jamezrin/lurkloot/releases/tags/v1.6.0": response(200, {
      id: 12,
      prerelease: true,
      body: marker,
      assets: reviewedAssets,
    }),
    "PATCH /repos/jamezrin/lurkloot/releases/12": response(200, { id: 12 }),
  });
  const client = new GitHubClient({
    repository: "jamezrin/lurkloot",
    token: "t",
    fetchImpl: routes.fetchImpl,
  });
  await assert.rejects(
    promotePrerelease({ ...reviewed, client, pr: 157, version: "1.6.0", notes: "n" }),
    /merged release PR/,
  );
  assert.ok(routes.calls.every(({ method }) => method === "GET"));
});

test("a candidate for another version is still refused", async () => {
  const marker = candidateMarker({ pr: 156, version: "1.7.0", head: "release/1.7.0" });
  const routes = recordingFetch({
    "GET /repos/jamezrin/lurkloot/git/ref/tags/v1.6.0": response(200, { object: { sha: "abc" } }),
    "GET /repos/jamezrin/lurkloot/releases/tags/v1.6.0": response(200, {
      id: 12,
      prerelease: true,
      body: marker,
    }),
  });
  const client = new GitHubClient({
    repository: "jamezrin/lurkloot",
    token: "t",
    fetchImpl: routes.fetchImpl,
  });
  await assert.rejects(
    () =>
      reconcilePrerelease({
        client,
        pr: 157,
        version: "1.6.0",
        sha: "abc",
        notes: "n",
        assets: [],
      }),
    /does not belong to release\/1\.6\.0/,
  );
});

test("a release with no ownership marker is refused", async () => {
  const routes = recordingFetch({
    "GET /repos/jamezrin/lurkloot/git/ref/tags/v1.6.0": response(200, { object: { sha: "abc" } }),
    "GET /repos/jamezrin/lurkloot/releases/tags/v1.6.0": response(200, {
      id: 12,
      prerelease: true,
      body: "hand written",
    }),
  });
  const client = new GitHubClient({
    repository: "jamezrin/lurkloot",
    token: "t",
    fetchImpl: routes.fetchImpl,
  });
  await assert.rejects(
    () =>
      reconcilePrerelease({
        client,
        pr: 157,
        version: "1.6.0",
        sha: "abc",
        notes: "n",
        assets: [],
      }),
    /does not belong to release\/1\.6\.0/,
  );
});
