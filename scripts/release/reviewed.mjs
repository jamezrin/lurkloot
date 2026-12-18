import { createHash } from "node:crypto";
import { candidateStatusContext } from "./checks.mjs";
import { expectedReleaseAssets, parseCandidateMarker } from "./pipeline.mjs";

const promotionContext = "release / verified assets";
const reviewedFragment = /#reviewed=([a-f0-9]{64}),([a-f0-9]{64}),([1-9][0-9]*)$/;

// Before promotion only the latest candidate result counts. Once stable, a
// candidate rerun can no longer publish and must not invalidate recovery.
export async function reviewedDigests(client, { sha, merge, version }) {
  if (![sha, merge].every((value) => /^[a-f0-9]{40}$/.test(value)))
    throw new Error("invalid release head");
  const release = await client.releaseByTag(`v${version}`);
  if (!release) throw new Error("missing release");
  const stable = !release.prerelease;
  const commit = stable ? merge : sha;
  const context = stable ? promotionContext : candidateStatusContext;
  const statuses = await client.request(
    client.repoPath(`/commits/${commit}/statuses?per_page=100`),
  );
  const ready = statuses.find((status) => status.context === context);
  const match = reviewedFragment.exec(ready?.target_url ?? "");
  if (ready?.state !== "success" || ready.creator?.login !== "github-actions[bot]" || !match)
    throw new Error(`no successful reviewed candidate on ${commit}`);
  return { manifest: match[1], digest: `sha256:${match[2]}`, backup: match[3] };
}

// Save the recovery record before the irreversible transition. If the PATCH
// fails, the release is still a prerelease and resolution ignores this record.
export async function recordPromotion(client, { merge, manifest, digest, backup }) {
  if (
    !/^[a-f0-9]{40}$/.test(merge)
    || !/^sha256:[a-f0-9]{64}$/.test(digest)
    || !/^[a-f0-9]{64}$/.test(manifest)
    || !/^[1-9][0-9]*$/.test(backup)
  )
    throw new Error("invalid promotion identity");
  await client.createStatus(merge, {
    context: promotionContext,
    state: "success",
    description: "Release assets verified for promotion",
    target_url: `https://github.com/${client.repository}/commit/${merge}#reviewed=${manifest},${digest.slice(7)},${backup}`,
  });
}

// Reconstruct the attestation runner's LC_ALL=C sha256sum output from
// GitHub's asset digests. Updater signatures are added separately by Release.
export function assertReviewedCandidate({ release, ref, sha, version, pr, manifest }) {
  if (!/^[a-f0-9]{40}$/.test(sha) || ref?.object?.sha !== sha)
    throw new Error("candidate tag no longer points at the reviewed release head");
  if (release.prerelease) {
    const owner = parseCandidateMarker(release.body);
    if (owner?.pr !== pr || owner?.version !== version)
      throw new Error("candidate does not belong to the merged release PR");
  }
  const assets = new Map(release.assets.map(({ name, digest }) => [name, digest]));
  const hash = createHash("sha256");
  for (const name of expectedReleaseAssets(version).sort()) {
    const digest = assets.get(name);
    if (name === "SHA256SUMS") {
      if (digest !== `sha256:${manifest}`) throw new Error("candidate checksum manifest changed");
      continue;
    }
    if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw new Error(`missing digest for ${name}`);
    hash.update(`${digest.slice(7)}  ${name}\n`);
  }
  if (hash.digest("hex") !== manifest)
    throw new Error("candidate assets differ from reviewed bytes");
}
