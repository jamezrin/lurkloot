import { afterEach, describe, expect, it, vi } from "vitest";
import { isUnattended } from "../src/core/unattendedTab";

const OWN = { managed: true, keepVideosUnmuted: true, ownTab: true, broughtToFront: false };

function page({ hidden = true, clicked = false, pictureInPicture = false } = {}): void {
  vi.stubGlobal("document", { hidden, pictureInPictureElement: pictureInPicture ? {} : null });
  vi.stubGlobal("navigator", { userActivation: { hasBeenActive: clicked } });
}

afterEach(() => vi.unstubAllGlobals());

describe("a farming page that plays for nobody", () => {
  it("is Lurkloot's own tab out of sight, or in front only because Lurkloot put it there", () => {
    page();
    expect(isUnattended(OWN)).toBe(true);
    // A tab no session holds yet.
    expect(isUnattended({ ...OWN, managed: false })).toBe(true);
    page({ hidden: false });
    expect(isUnattended({ ...OWN, broughtToFront: true })).toBe(true);
    expect(isUnattended(OWN)).toBe(false);
  });

  it("is never the user's own tab, nor one whose background does not answer", () => {
    page();
    expect(isUnattended({ ...OWN, ownTab: false })).toBe(false);
    expect(isUnattended(undefined)).toBe(false);
  });

  it("is the user's once they clicked in it, also when it is out of sight again", () => {
    page({ clicked: true });
    expect(isUnattended(OWN)).toBe(false);
    page({ clicked: true, hidden: false });
    expect(isUnattended({ ...OWN, broughtToFront: true })).toBe(false);
  });

  it("is the user's while its video plays in picture-in-picture", () => {
    page({ pictureInPicture: true });
    expect(isUnattended(OWN)).toBe(false);
  });

  it("works in a browser without either interface", () => {
    vi.stubGlobal("document", { hidden: true });
    vi.stubGlobal("navigator", {});
    expect(isUnattended(OWN)).toBe(true);
  });
});
