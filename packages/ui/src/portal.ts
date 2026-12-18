import React from "react";

/** Classes every floating popup's Positioner carries. In a zoomed window
 * frame, window.css keeps the positioner out of the zoom and zooms its content
 * through `floating-positioner`. The sizes Base UI publishes on the positioner
 * (--anchor-width, --available-width, --available-height) are screen lengths,
 * so a popup divides them by var(--window-zoom,1). */
export const FLOATING_POSITIONER_CLASS = "floating-positioner z-50 outline-none";

/** Where a floating popup (a select's list, a menu) should be portalled.
 *
 * In the extension that is the document body. The site demo mounts the popup
 * inside a shadow root, whose stylesheet a popup in the page's body would not
 * see, so there the popup goes into the shadow root instead, under the element
 * that carries the theme when there is one. The returned ref goes on any element
 * inside the popup. */
export function usePortalContainer(): [
  (node: Element | null) => void,
  HTMLElement | ShadowRoot | null,
] {
  const [container, setContainer] = React.useState<HTMLElement | ShadowRoot | null>(null);
  const ref = React.useCallback((node: Element | null) => {
    if (!node) return;
    // A modal dialog makes everything outside it inert, including body portals.
    const drawer = node.closest<HTMLElement>("dialog[data-phone-drawer]");
    if (drawer) {
      setContainer(drawer);
      return;
    }
    // A shadow root is a document fragment with a host; checked structurally,
    // since not every environment the popup renders in defines ShadowRoot.
    const root = node.getRootNode();
    setContainer(
      root.nodeType === 11 && "host" in root
        ? (node.closest<HTMLElement>("[data-theme-root]") ?? (root as ShadowRoot))
        : node.ownerDocument.body,
    );
  }, []);
  return [ref, container];
}
