#!/usr/bin/env node

import { appendFile, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import process from "node:process";
import { changelogPath, checkWorkspace, prepareWorkspace } from "../release.mjs";
import { isMainModule } from "./main-module.mjs";
import { latestVersion, nextVersion, releaseVersion } from "./version.mjs";
import { releaseNotes } from "./notes.mjs";
import {
  ChromeWebStoreClient,
  publishAction,
  serviceAccountToken,
  waitForUpload,
} from "../cws.mjs";
import { AddonsClient, plainReleaseNotes, publishVersion } from "../amo.mjs";
import { assertReleaseAssets, releasePolicy } from "./pipeline.mjs";
import {
  GitHubClient,
  reconcilePrerelease,
  prereleaseTags,
  promotePrerelease,
  setCandidateStatuses,
  setCommitStatus,
  upsertComment,
} from "./github.mjs";
import { reviewedDigests } from "./reviewed.mjs";
import { createRepositoryToken } from "./github-app.mjs";
import { syncBranches } from "./sync.mjs";
import { stripUpdaterAssets, writeUpdaterAssets } from "./updater.mjs";
import { applyRepositoryConfig, repositoryConfiguration } from "./repository-config.mjs";

export function parseArgs(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 2) {
    if (!argv[index].startsWith("--")) throw new Error(`expected a flag, received ${argv[index]}`);
    values[argv[index].slice(2)] = argv[index + 1] ?? "";
  }
  return values;
}

export function resolveVersion({ tags, bump, version }) {
  if (version) {
    // An operator-typed override becomes a manifest version, so reject a tag-style v prefix here
    // rather than letting it fail later once the release branch already exists.
    return releaseVersion(version);
  }
  return nextVersion(latestVersion(tags), bump);
}

export function resolvePolicy({ labels = "", head = "", tags = "", exclude = "" }) {
  return releasePolicy({
    labels: labels
      .split(",")
      .map((label) => label.trim())
      .filter(Boolean),
    head,
    tags: tags.split(/\s+/).filter(Boolean),
    exclude: exclude.split(/\s+/).filter(Boolean),
  });
}

export function candidateStatus({ version, sha = "", state, url = "" }) {
  const lines = [`## Release candidate ${version}`, "", `- State: **${state}**`];
  if (sha) lines.push(`- Source: \`${sha.slice(0, 7)}\``);
  if (url) lines.push(`- Candidate: ${url}`);
  lines.push("- Site: https://next.lurkloot.pages.dev");
  return lines.join("\n");
}

export function formatAppTokenOutput(token) {
  return `::add-mask::${token}\ntoken=${token}\n`;
}

export function configureApplyRequested({ apply }) {
  if (apply === undefined || apply === "false") return false;
  if (apply === "true") return true;
  throw new Error("--apply must be true or false");
}

export function pendingNotesAllowed({ pending }) {
  if (pending === undefined || pending === "false") return false;
  if (pending === "true") return true;
  throw new Error("--pending must be true or false");
}

// The add-on's gecko id, as declared in packages/extension/wxt.config.ts.
// lurkloot@jamezrin.name is already registered on AMO, so a new submission with it fails.
export const FIREFOX_ADDON_ID = "lurkloot@jamezrin.com";
export const FIREFOX_REVIEWER_NOTES = "packages/extension/amo/reviewer-notes.txt";

// Firefox Add-ons publication starts once both credentials exist in the production environment.
// Until the listing has been submitted by hand there are none, and the step skips; one without
// the other is a misconfiguration.
export function amoPublishingEnabled({ issuer, secret }) {
  if (!issuer && !secret) return false;
  if (issuer && secret) return true;
  throw new Error("AMO_JWT_ISSUER and AMO_JWT_SECRET must be set together");
}

function githubClient() {
  return new GitHubClient({
    repository: process.env.GITHUB_REPOSITORY,
    token: process.env.GITHUB_TOKEN || process.env.GH_TOKEN,
  });
}

async function emit(outputs) {
  const text = Object.entries(outputs)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `${text}\n`);
  else process.stdout.write(`${text}\n`);
}

const commands = {
  async policy(values) {
    await emit(resolvePolicy(values));
  },
  async "next-version"(values) {
    const tags = (values.tags ?? "").split(/\s+/).filter(Boolean);
    await emit({
      version: resolveVersion({ tags, bump: values.bump, version: values.version ?? "" }),
    });
  },
  async "prepare-workspace"(values) {
    await prepareWorkspace(values.version, values.date);
    await checkWorkspace();
  },
  async notes(values) {
    const changelog = JSON.parse(await readFile(changelogPath, "utf8"));
    const pending = pendingNotesAllowed(values);
    await writeFile(values.out, `${releaseNotes(changelog, values.version, { pending })}\n`);
  },
  async "publish-candidate"(values) {
    const entries = await readdir(values.assets, { withFileTypes: true });
    const files = entries.filter((entry) => entry.isFile());
    assertReleaseAssets({
      names: files.map((entry) => basename(entry.name)),
      version: values.version,
    });
    const assets = await Promise.all(
      files.map(async (entry) => ({
        name: basename(entry.name),
        bytes: await readFile(join(values.assets, entry.name)),
      })),
    );
    await reconcilePrerelease({
      client: githubClient(),
      pr: Number(values.pr),
      version: values.version,
      sha: values.sha,
      notes: await readFile(values.notes, "utf8"),
      assets,
    });
  },
  // The desktop updater's files (#1028), which only the stable release carries: stripped from a
  // downloaded release before its reviewed assets are checked, then signed and written again.
  async "strip-updater-assets"(values) {
    await stripUpdaterAssets({ assetsDir: values.assets, version: values.version });
  },
  async "updater-assets"(values) {
    if (!process.env.TAURI_SIGNING_PRIVATE_KEY)
      throw new Error("TAURI_SIGNING_PRIVATE_KEY is not set; the production environment holds it");
    const written = await writeUpdaterAssets({
      assetsDir: values.assets,
      outDir: values.out,
      version: values.version,
      repository: values.repository,
    });
    process.stdout.write(`${written.join("\n")}\n`);
  },
  async "assert-assets"(values) {
    const entries = await readdir(values.assets, { withFileTypes: true });
    assertReleaseAssets({
      names: entries.filter((entry) => entry.isFile()).map((entry) => basename(entry.name)),
      version: values.version,
    });
  },
  async "candidate-comment"(values) {
    await upsertComment({
      client: githubClient(),
      pr: Number(values.pr),
      body: candidateStatus(values),
    });
  },
  async "commit-status"(values) {
    await setCommitStatus({
      client: githubClient(),
      sha: values.sha,
      state: values.state,
      targetUrl: values["target-url"] ?? "",
    });
  },
  async "candidate-checks"(values) {
    await setCandidateStatuses({
      client: githubClient(),
      sha: values.sha,
      state: values.state,
      targetUrl: values["target-url"] ?? "",
    });
  },
  async "prerelease-tags"() {
    const tags = await prereleaseTags({ client: githubClient() });
    process.stdout.write(`${tags.join(" ")}\n`);
  },
  async "reviewed-candidate"(values) {
    await emit(await reviewedDigests(githubClient(), values));
  },
  async "promote-release"(values) {
    const { tag, promoted } = await promotePrerelease({
      sha: values.sha,
      manifest: values.manifest,
      merge: values.merge,
      digest: values.digest,
      backup: values.backup,
      client: githubClient(),
      pr: Number(values.pr),
      version: values.version,
      notes: await readFile(values.notes, "utf8"),
    });
    process.stdout.write(`${promoted ? "promoted" : "already promoted"} ${tag}\n`);
  },
  async "app-token"() {
    const result = await createRepositoryToken({
      appId: process.env.RELEASE_SYNC_APP_ID,
      privateKey: process.env.RELEASE_SYNC_APP_PRIVATE_KEY,
      repository: process.env.GITHUB_REPOSITORY,
    });
    process.stdout.write(`::add-mask::${result.token}\n`);
    if (process.env.GITHUB_OUTPUT)
      await appendFile(process.env.GITHUB_OUTPUT, `token=${result.token}\n`);
    else process.stdout.write(`token=${result.token}\n`);
  },
  async "verify-sync"() {
    await emit(await syncBranches({ verifyOnly: true }));
  },
  async "push-verified-sync"() {
    const expectedIdentity = process.env.VERIFIED_SYNC;
    if (!expectedIdentity) throw new Error("missing verified sync identity");
    await emit(await syncBranches({ expectedIdentity }));
  },
  async "sync-branches"(values) {
    const result = await syncBranches({ remote: values.remote || "origin" });
    await emit(result);
  },
  async "configure-repository"(values) {
    const syncAppId = Number(values["sync-app-id"]);
    const configuration = repositoryConfiguration(syncAppId);
    if (!configureApplyRequested(values)) {
      process.stdout.write(`${JSON.stringify(configuration, null, 2)}\n`);
      return;
    }
    await applyRepositoryConfig({ client: githubClient(), syncAppId });
    process.stdout.write("repository release rulesets applied\n");
  },
  async "amo-release"(values) {
    const issuer = process.env.AMO_JWT_ISSUER;
    const secret = process.env.AMO_JWT_SECRET;
    if (!amoPublishingEnabled({ issuer, secret })) {
      process.stdout.write("firefox add-ons: no credentials configured, skipping\n");
      return;
    }
    const changelog = JSON.parse(await readFile(changelogPath, "utf8"));
    const result = await publishVersion({
      client: new AddonsClient({ issuer, secret, addonId: FIREFOX_ADDON_ID }),
      version: values.version,
      packageBytes: await readFile(values.package),
      packageName: basename(values.package),
      sourceBytes: await readFile(values.sources),
      sourceName: basename(values.sources),
      approvalNotes: (await readFile(FIREFOX_REVIEWER_NOTES, "utf8")).trim(),
      releaseNotes: plainReleaseNotes(releaseNotes(changelog, values.version)),
    });
    process.stdout.write(
      `firefox add-ons: ${result.action} ${values.version} (file status ${result.status})\n`,
    );
    if (result.warning)
      process.stdout.write(
        `::warning::Firefox Add-ons kept the existing notes: ${result.warning}\n`,
      );
  },
  async "cws-release"(values) {
    const client = new ChromeWebStoreClient({
      publisherId: process.env.CWS_PUBLISHER_ID,
      extensionId: process.env.CWS_EXTENSION_ID,
      accessToken: await serviceAccountToken(JSON.parse(process.env.CWS_SERVICE_ACCOUNT_JSON)),
    });
    const action = publishAction(await client.status(), values.version);
    if (action !== "upload") {
      process.stdout.write(`chrome web store: ${action}, nothing to do\n`);
      return;
    }
    const bytes = await readFile(values.package);
    await waitForUpload(client, await client.upload(bytes, `lurkloot-${values.version}.zip`));
    await client.publish();
    process.stdout.write(
      `chrome web store: submitted ${values.version} with immediate publication\n`,
    );
  },
};

if (isMainModule(import.meta.url)) {
  const [name, ...rest] = process.argv.slice(2);
  const command = commands[name];
  if (!command) {
    process.stderr.write(`usage: cli.mjs <${Object.keys(commands).join(" | ")}>\n`);
    process.exit(1);
  }
  command(parseArgs(rest)).catch((error) => {
    process.stderr.write(`release: ${error.message}\n`);
    process.exit(1);
  });
}
