// Guide pages that moved keep their old addresses (public/_redirects). Released
// desktop apps open the old desktop page, so check every redirect starts at an
// address no page has taken and ends on one this site builds.
import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import test from "node:test";
import { INSTALL_UPDATE_LINK } from "../../app-ui/src/desktopHost.ts";

const dist = (path) => new URL(`../dist${path.replace(/\/?$/, "/")}index.html`, import.meta.url);
const isPage = (path) =>
  access(dist(path)).then(
    () => true,
    () => false,
  );

test("redirects the guide's old addresses to pages that exist", async () => {
  const file = await readFile(new URL("../dist/_redirects", import.meta.url), "utf8");
  const rules = file
    .split("\n")
    .filter((line) => line.trim() && !line.startsWith("#"))
    .map((line) => line.trim().split(/\s+/));
  assert.ok(rules.length > 0);
  for (const [from, to, status] of rules) {
    assert.equal(status, "301", from);
    assert.equal(await isPage(from), false, `${from} is still a page`);
    assert.equal(await isPage(to), true, `${to} is a page of the site`);
  }
  const shipped = new URL(INSTALL_UPDATE_LINK).pathname;
  assert.ok(
    (await isPage(shipped)) || rules.some(([from]) => from === shipped),
    `${shipped}, which the desktop app links to, still leads somewhere`,
  );
});
