// @vitest-environment happy-dom
// Segmented and Checkbox are Base UI parts, which need real mouse events.
import type React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Checkbox, Segmented } from "../../ui/src/controls";

let root: Root | undefined;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

function mount(node: React.ReactElement): HTMLElement {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.body.innerHTML = "<div id=app></div>";
  const container = document.getElementById("app")!;
  act(() => {
    root = createRoot(container);
    root.render(node);
  });
  return container;
}

describe("Segmented", () => {
  const options = [
    { value: "all", label: "All", count: 3 },
    { value: "drops", label: "Drops", count: 2 },
  ];

  it("presses the current option and reports a new pick", () => {
    const onChange = vi.fn();
    const container = mount(
      <Segmented
        label="Show"
        value="all"
        options={options}
        onChange={onChange}
        itemAttribute="data-facet"
      />,
    );
    const item = (value: string) =>
      container.querySelector<HTMLButtonElement>(`[data-facet="${value}"]`)!;

    expect(item("all").getAttribute("aria-pressed")).toBe("true");
    expect(item("drops").getAttribute("aria-pressed")).toBe("false");
    expect(item("drops").textContent).toBe("Drops2");

    act(() => item("drops").click());
    expect(onChange).toHaveBeenCalledWith("drops");
  });

  it("keeps its choice in sight when it is disabled", () => {
    const onChange = vi.fn();
    const container = mount(
      <Segmented
        label="Show"
        value="all"
        options={options}
        onChange={onChange}
        disabled
        itemAttribute="data-facet"
      />,
    );
    const item = (value: string) =>
      container.querySelector<HTMLButtonElement>(`[data-facet="${value}"]`)!;
    expect(item("all").getAttribute("aria-pressed")).toBe("true");
    expect(item("drops").disabled).toBe(true);
    act(() => item("drops").click());
    expect(onChange).not.toHaveBeenCalled();
  });

  it("never un-presses the only pressed option", () => {
    const onChange = vi.fn();
    const container = mount(
      <Segmented
        label="Show"
        value="all"
        options={options}
        onChange={onChange}
        itemAttribute="data-facet"
      />,
    );
    act(() => container.querySelector<HTMLButtonElement>('[data-facet="all"]')!.click());
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe("Segmented without a value", () => {
  it("presses no option, keeps one in the tab order and reports any pick", () => {
    const onChange = vi.fn();
    const container = mount(
      <Segmented
        label="Show"
        value={undefined}
        options={[
          { value: "all", label: "All" },
          { value: "drops", label: "Drops" },
        ]}
        onChange={onChange}
        itemAttribute="data-facet"
      />,
    );
    const items = [...container.querySelectorAll<HTMLButtonElement>("[data-facet]")];
    expect(items.map((item) => item.getAttribute("aria-pressed"))).toEqual(["false", "false"]);
    expect(items.filter(({ tabIndex }) => tabIndex === 0)).toHaveLength(1);
    for (const item of items) act(() => item.click());
    expect(onChange.mock.calls).toEqual([["all"], ["drops"]]);
  });
});

describe("Checkbox", () => {
  it("is a real checkbox that reports the next state", () => {
    const onChange = vi.fn();
    const container = mount(
      <Checkbox
        checked={false}
        onChange={onChange}
        label="Farm Rust"
        attributes={{ "data-game-select": "" }}
      />,
    );
    const box = container.querySelector<HTMLButtonElement>("[data-game-select]")!;

    expect(box.getAttribute("role")).toBe("checkbox");
    expect(box.getAttribute("aria-checked")).toBe("false");
    act(() => box.click());
    expect(onChange).toHaveBeenCalledWith(true);
  });
});
