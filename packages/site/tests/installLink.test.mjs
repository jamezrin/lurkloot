import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { EXTERNAL_URLS, INSTALL_PATH, LINKS } from "../src/consts.ts";

test("attributes Firefox Add-ons website referrals like the Chrome Web Store", () => {
  const url = new URL(LINKS.firefox);

  assert.equal(url.origin + url.pathname, EXTERNAL_URLS.firefox);
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    utm_source: "lurkloot_website",
    utm_medium: "referral",
    utm_campaign: "extension_install",
  });
});

const page = (path) => readFile(new URL(`../dist/${path}`, import.meta.url), "utf8");
const anchorsIn = (html) =>
  [...html.matchAll(/<a\b([^>]*)>(.*?)<\/a>/gs)].map(([, attributes, body]) => ({
    href: attributes
      .match(/href="([^"]*)"/)?.[1]
      .replaceAll("&amp;", "&")
      .replaceAll("&#38;", "&"),
    text: body
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
  }));

// A visitor picks their browser, the desktop app or the CLI there, so no
// button has to guess which store suits them.
test("sends every Get Lurkloot button to the homepage's install section", async () => {
  for (const path of [
    "index.html",
    "twitch-drops-farmer/index.html",
    "kick-drops-farmer/index.html",
    "guide/getting-started/install/index.html",
  ]) {
    const buttons = anchorsIn(await page(path)).filter(({ text }) => /^Get Lurkloot/.test(text));
    assert.ok(buttons.length > 0, `${path} has Get Lurkloot buttons`);
    for (const { href, text } of buttons) assert.equal(href, INSTALL_PATH, `${path}: ${text}`);
  }
  assert.match(await page("index.html"), new RegExp(`id="${INSTALL_PATH.split("#")[1]}"`));
});

test("offers a button for each browser store in the install section", async () => {
  const anchors = anchorsIn(await page("index.html"));
  const hrefOf = (label) => anchors.find(({ text }) => text.startsWith(label))?.href;
  assert.equal(hrefOf("Get for Chrome"), LINKS.chrome);
  assert.equal(hrefOf("Get for Firefox"), LINKS.firefox);
});

test("lists Firefox among the supported browsers in structured data", async () => {
  const html = await readFile(new URL("../dist/index.html", import.meta.url), "utf8");
  const software = [...html.matchAll(/<script type="application\/ld\+json">([^<]+)<\/script>/g)]
    .map((match) => JSON.parse(match[1]))
    .find((block) => block["@type"] === "SoftwareApplication");

  assert.match(software.operatingSystem, /Firefox/);
  assert.match(software.operatingSystem, /Chrome/);
});

test("routes Android testers through the alpha guide instead of an expiring APK", async () => {
  const guide = "/guide/android/install";
  for (const path of ["index.html", "guide/getting-started/ways-to-run/index.html"]) {
    assert.ok(
      anchorsIn(await page(path)).some(({ href, text }) => href === guide && /Android/i.test(text)),
      path,
    );
  }
  const install = await page("guide/android/install/index.html");
  assert.match(install, /Twitch/);
  assert.match(install, /Link with a TV code/);
  assert.match(install, /Check for updates/);
  assert.ok(
    anchorsIn(install).some(({ href }) => href === `${EXTERNAL_URLS.github}/releases/latest`),
  );
  assert.doesNotMatch(install, /\/actions\/runs\/\d+\/artifacts\//);
});
