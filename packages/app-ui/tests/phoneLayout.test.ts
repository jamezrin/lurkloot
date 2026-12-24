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

const sheet = new CSSStyleSheet();
sheet.replaceSync(css);

function styleUnder(query: string, selector: string) {
  const media = Array.from(sheet.cssRules).find(
    (rule): rule is CSSMediaRule => rule instanceof CSSMediaRule && rule.conditionText === query,
  );
  return Array.from(media?.cssRules ?? []).find(
    (rule): rule is CSSStyleRule => rule instanceof CSSStyleRule && rule.selectorText === selector,
  )?.style;
}

describe("phone layout", () => {
  it("turns on for a narrow or a short screen", () => {
    expect(PHONE_LAYOUT_QUERY).toBe("(max-width: 600px), (max-height: 500px)");
  });

  it("styles the drawer under the query that turns it on", () => {
    expect(styleUnder(PHONE_LAYOUT_QUERY, "dialog[data-phone-drawer]")?.position).toBe("fixed");
  });

  it("moves the bar of pages to the side only on a short, wide screen", () => {
    const sideways = "(width > 600px) and (max-height: 500px)";
    expect(styleUnder(sideways, "main.phone-frame [data-phone-nav]")?.gridArea).toBe("1 / 1");
    expect(styleUnder(sideways, "main.phone-frame [data-frame-content]")?.gridArea).toBe("1 / 2");
  });

  // An update stays up until it is dismissed, and would cover the pages (#1452).
  it("keeps the app's notices above the bar of pages", () => {
    const button = Array.from(sheet.cssRules).find(
      (rule): rule is CSSStyleRule =>
        rule instanceof CSSStyleRule && rule.selectorText === "[data-phone-nav] button",
    );
    expect(button?.style.minHeight).toBe("62px");
    expect(styleUnder("(max-width: 600px)", "[data-app-notices]")?.bottom).toBe(
      "calc(62px + 1rem)",
    );
  });

  it("scrolls the whole drawer instead of just its entries on short screens", () => {
    const short = "(max-height: 500px)";
    const drawer = '#window-sidebar[data-sidebar="expanded"]';
    expect(styleUnder(short, drawer)?.overflowY).toBe("auto");
    const entries = styleUnder(short, `${drawer} [data-sidebar-entries]`);
    expect(entries?.overflow).toBe("visible");
    expect(entries?.flexShrink).toBe("0");
  });
});
