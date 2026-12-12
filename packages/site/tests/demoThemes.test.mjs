// Runs the built homepage in Chromium: the demo's themes must restyle the popup
// and nothing around it, and a guide page must keep its own dark theme.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const dist = fileURLToPath(new URL("../dist", import.meta.url));
const TYPES = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

let server;
let browser;
let origin;

before(async () => {
  server = createServer(async (request, response) => {
    const path = normalize(decodeURIComponent(new URL(request.url, "http://site").pathname));
    const file = join(dist, path.endsWith("/") ? `${path}index.html` : path);
    try {
      const body = await readFile(file);
      response.writeHead(200, {
        "content-type": TYPES[extname(file)] ?? "application/octet-stream",
      });
      response.end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ executablePath: process.env.CWS_CHROME_BINARY });
});

after(async () => {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
});

async function open(path, colorScheme) {
  const page = await browser.newPage({
    colorScheme,
    reducedMotion: "reduce",
    viewport: { width: 1280, height: 900 },
  });
  // Nothing here needs the network beyond the built site.
  await page.route(
    (url) => url.origin !== origin,
    (route) => route.abort(),
  );
  const missing = [];
  page.on("response", (response) => {
    if (response.url().startsWith(origin) && response.status() === 404)
      missing.push(response.url());
  });
  await page.goto(`${origin}${path}`, { waitUntil: "domcontentloaded" });
  return { page, missing };
}

test("the demo applies a theme to the popup and leaves the page alone", async () => {
  const { page, missing } = await open("/", "dark");
  const demo = page.locator(".sg-demo__host");
  const root = demo.locator("[data-theme-root]");
  const pageStyle = () =>
    page.evaluate(() => [
      { ...document.documentElement.dataset },
      document.documentElement.getAttribute("style"),
      getComputedStyle(document.body).backgroundColor,
    ]);

  await demo.locator('button[data-view="settings"]').click();
  const picker = demo.locator('[data-tour="themes"]');
  await picker.waitFor();
  const before = await pageStyle();

  await picker.locator("summary").last().click();
  await picker.getByRole("button", { name: "The Lands Between" }).click();
  assert.equal(await root.getAttribute("data-theme"), "lands-between");
  assert.match(
    await demo
      .locator(".rail")
      .first()
      .evaluate((rail) => getComputedStyle(rail).backgroundImage),
    /url\(/,
  );
  // Its heading font has to come from the page: a shadow root cannot load one.
  assert.ok(
    await page.evaluate(async () => (await document.fonts.load('700 16px "Cinzel"')).length > 0),
  );

  // A forced scheme beats the visitor's system, menus included.
  await picker.getByRole("button", { name: "Always light", exact: true }).click();
  assert.equal(await root.getAttribute("data-scheme"), "light");
  await demo.getByRole("combobox").first().click();
  const menu = demo.getByRole("listbox");
  await menu.waitFor();
  assert.equal(
    await menu.evaluate((node) => getComputedStyle(node).getPropertyValue("--surface")),
    "#fff",
  );

  await page.waitForLoadState("networkidle");
  assert.deepEqual(await pageStyle(), before);
  assert.deepEqual(missing, []);
  await page.close();
});

test("a popup preview leaves the guide's theme alone", async () => {
  const { page } = await open("/guide/popup/queue/", "light");
  const figure = page.locator("figure.guide-popup").first();
  await figure.scrollIntoViewIfNeeded();
  await figure.locator("main[data-platform]").waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "dark");
  assert.equal(await figure.locator("[data-theme-root]").count(), 0);
  await page.close();
});
