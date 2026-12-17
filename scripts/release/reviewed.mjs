import { createHash } from "node:crypto";
import { candidateStatusContext } from "./checks.mjs";
import { expectedReleaseAssets, parseCandidateMarker } from "./pipeline.mjs";

// The merge's second parent is the reviewed head, including on manual recovery.
// Read the newest ready status, never an older success under a pending rebuild.
export async function reviewedDigests(client, sha) {
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error("invalid release head");
  const statuses = await client.request(client.repoPath(`/commits/${sha}/statuses?per_page=100`));
  const ready = statuses.find(({ context }) => context === candidateStatusContext);
  const match = /#reviewed=([a-f0-9]{64}),([a-f0-9]{64})$/.exec(ready?.target_url ?? "");
  if (ready?.state !== "success" || ready.creator?.login !== "github-actions[bot]" || !match)
    throw new Error(`no successful reviewed candidate on ${sha}`);
  return { manifest: match[1], digest: `sha256:${match[2]}` };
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
