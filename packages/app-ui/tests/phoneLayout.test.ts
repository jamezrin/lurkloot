import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PHONE_LAYOUT_QUERY } from "../src/phoneLayout";

// A phone held sideways is wide enough for the sidebar but too short for it, so
// the phone layout also turns on for a short screen. The app opens the drawer
// under PHONE_LAYOUT_QUERY and the stylesheet styles it under the same query:
// were they to drift, a short or narrow screen would get a drawer with no
// drawer styles, or the styles without the drawer.
const css = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), "../src/styles.css"),
  "utf8",
);

describe("phone layout", () => {
  it("turns on for a narrow or a short screen", () => {
    expect(PHONE_LAYOUT_QUERY).toBe("(max-width: 600px), (max-height: 500px)");
  });

  it("styles the drawer under the query that turns it on", () => {
    expect(css).toContain(`@media ${PHONE_LAYOUT_QUERY} {`);
  });

  it("moves the bar of pages to the side only on a short, wide screen", () => {
    expect(css).toContain("@media (width > 600px) and (max-height: 500px) {");
  });
});
