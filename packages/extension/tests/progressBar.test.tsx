import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { AnimatePresence } from "motion/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProgressBar, progressFillOffset } from "../../popup-ui/src/primitives";

let root: Root | undefined;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

function mount(element: React.ReactElement): HTMLElement {
  const { document, window } = parseHTML("<div id=app></div>");
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.getElementById("app")!;
  act(() => {
    root = createRoot(container);
    root.render(element);
  });
  return container;
}

const fills = (container: HTMLElement) => [
  ...container.querySelectorAll<HTMLElement>("[data-progress-fill]"),
];

describe("ProgressBar", () => {
  it("offsets its full-width fill by what is not done yet", () => {
    expect(progressFillOffset(0)).toBe(-100);
    expect(progressFillOffset(-5)).toBeLessThanOrEqual(-100);
    // Any progress shows at least a sliver, as the width-based bar did.
    expect(progressFillOffset(1)).toBe(-96);
    expect(progressFillOffset(40)).toBe(-60);
    expect(progressFillOffset(100)).toBe(0);
    expect(progressFillOffset(140)).toBe(0);
  });

  // Animating the width re-laid-out the page on every frame; the fill moves
  // by transform instead, which the compositor animates.
  it("moves its fill with a transform, never by width", () => {
    const [fill] = fills(mount(<ProgressBar value={40} />));
    expect(fill!.getAttribute("style")).toContain("translateX(-60%)");
    expect(fill!.getAttribute("style")).not.toMatch(/(^|;|\s)width:/);
    expect(fill!.className).toContain("lurk-progress");
  });

  it("fills in when it appears, as Motion animated it", () => {
    const [fill] = fills(mount(<ProgressBar value={40} />));
    expect(fill!.className).toContain("lurk-progress-in");
  });

  // Motion skips the initial animation of what an AnimatePresence with
  // initial={false} already holds on its first render: an open card's bars
  // when the popup opens. A bar that appears later fills in.
  it("follows AnimatePresence initial={false} as Motion did", () => {
    let reveal!: () => void;
    function Card() {
      const [later, setLater] = useState(false);
      reveal = () => setLater(true);
      return (
        <AnimatePresence initial={false}>
          <div key="first">
            <ProgressBar value={20} />
          </div>
          {later ? (
            <div key="later">
              <ProgressBar value={60} />
            </div>
          ) : null}
        </AnimatePresence>
      );
    }
    const container = mount(<Card />);
    act(() => reveal());
    const [first, later] = fills(container);
    expect(first!.className).not.toContain("lurk-progress-in");
    expect(later!.className).toContain("lurk-progress-in");
  });
});
