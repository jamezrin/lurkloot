import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("release introductions precede the changes and are optional", async () => {
  const html = await readFile(new URL("../dist/changelog/index.html", import.meta.url), "utf8");
  const release = (version) => {
    const start = html.indexOf(`id="v${version}"`);
    assert.notEqual(start, -1);
    return html.slice(start, html.indexOf("</section>", start));
  };
  const major = release("2.0.0");
  assert.match(major, /class="release-description"/);
  assert.match(major, /href="https:\/\/github.com\/Nevicar"[^>]*>@Nevicar<\/a>/);
  assert.match(major, /href="https:\/\/github.com\/jamezrin\/lurkloot"/);
  assert.ok(major.indexOf("@Nevicar") < major.indexOf("<ul"));
  assert.doesNotMatch(release("1.25.0"), /release-description/);
});
