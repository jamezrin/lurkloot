import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { scrollIntoPanel } from "../../popup-ui/src/primitives";
import { appTabWindowFrame } from "../src/core/appTab";

const PACKAGES = join(__dirname, "../..");
const read = (path: string) => readFileSync(join(PACKAGES, path), "utf8");

// The extension's app tab and the CLI's app UI draw the same views in the same
// window frame, so one must not be sized or laid out differently from the other.
describe("the window frame's hosts", () => {
  it.each([
    ["the extension's app tab", "extension/entrypoints/app/main.tsx"],
    ["the app UI", "app-ui/src/styles.css"],
  ])("sizes the page with the shared window.css in %s", (_, path) => {
    expect(read(path)).toContain("@lurkloot/popup-ui/window.css");
  });

  it("leaves the page zoom to window.css", () => {
    expect(read("app-ui/src/styles.css")).not.toMatch(/\bzoom:/);
  });

  it("keeps a dragged row out of the zoom, so it stays under the pointer", () => {
    expect(read("popup-ui/src/window.css")).toMatch(
      /\[data-dnd-dragging\] \{\s*zoom: calc\(1 \/ var\(--window-zoom\)\);/,
    );
  });

  // Base UI places a popup with lengths measured on screen. Inside the zoom they
  // are multiplied again, and the popup opens away from its trigger or off the
  // page, which then scrolls sideways.
  it("zooms the host's root and what a floating popup holds, never body or the positioner", () => {
    const css = read("popup-ui/src/window.css").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(css).toMatch(/#root,\s*\.floating-positioner > \* \{\s*zoom: var\(--window-zoom\);/);
    expect(css).not.toMatch(
      /(^|[\s,}])(html|body|\.floating-positioner)\s*(,[^{}]*)?\{[^}]*\bzoom:/,
    );
    expect(read("extension/entrypoints/app/index.html")).toContain('<div id="root">');
    expect(read("app-ui/index.html")).toContain('<div id="root">');
  });

  const popupUiSources = readdirSync(join(PACKAGES, "popup-ui/src"))
    .filter((name) => name.endsWith(".tsx"))
    .map((name) => [name, read(`popup-ui/src/${name}`)] as const);

  it("marks every floating popup's positioner", () => {
    const positioners = popupUiSources.flatMap(([name, source]) =>
      [...source.matchAll(/<\w+\.Positioner\b[\s\S]*?className=(.*)/g)].map(
        (match) => [name, match[1]] as const,
      ),
    );
    expect(positioners.length).toBeGreaterThanOrEqual(6);
    expect(
      positioners.filter(([, classes]) => !classes?.includes("FLOATING_POSITIONER_CLASS")),
    ).toEqual([]);
  });

  it("takes the sizes Base UI measures on screen out of the zoom", () => {
    const unscaled = popupUiSources.flatMap(([name, source]) =>
      [
        ...source.matchAll(
          /var\(--(?:anchor|available)-(?:width|height)\)(?!\/var\(--window-zoom,1\))/g,
        ),
      ].map((match) => `${name}: ${match[0]}`),
    );
    expect(unscaled).toEqual([]);
  });

  it("scrolls a panel by its own lengths when the frame is zoomed", () => {
    const scrolledTo = (zoom: string) => {
      let top: number | undefined;
      const panel = {
        scrollTop: 40,
        getBoundingClientRect: () => ({ top: 100 }),
        scrollTo: (options: ScrollToOptions) => {
          top = options.top;
        },
      };
      const element = {
        closest: () => panel,
        getBoundingClientRect: () => ({ top: 600 }),
      };
      vi.stubGlobal("getComputedStyle", () => ({
        scrollMarginTop: "8px",
        getPropertyValue: (name: string) => (name === "--window-zoom" ? zoom : ""),
      }));
      scrollIntoPanel(element as unknown as Element);
      vi.unstubAllGlobals();
      return top;
    };
    expect(scrolledTo("1.25")).toBe(432);
    expect(scrolledTo("1")).toBe(532);
    expect(scrolledTo("")).toBe(532);
  });

  it("combines the drops views in both", () => {
    expect(appTabWindowFrame(localStorageStub).combineDropViews).toBe(true);
    expect(read("app-ui/src/App.tsx")).toMatch(/combineDropViews: true/);
  });
});

// Popup.tsx is the runtime and the views; each frame arranges them in its own
// file, and what only one host has stays in that host (#1233).
describe("the frames' boundary", () => {
  const popupUi = (name: string) => read(`popup-ui/src/${name}`);
  const importsOf = (source: string) =>
    [...source.matchAll(/\bfrom "([^"]+)"|\bimport\("([^"]+)"\)/g)].map(
      (match) => (match[1] ?? match[2])!,
    );

  it("leaves the rail, the status strip and the window's shell to the frames", () => {
    expect(popupUi("Popup.tsx")).not.toMatch(
      /<(WorkspaceRail|StatusStrip|WindowHeader|AccountSwitcher|main)\b|_FRAME_CLASS|data-frame/,
    );
  });

  it("keeps each frame apart from the other and from the runtime", () => {
    const forbidden = {
      "frame.tsx": ["./Popup", "./compactFrame", "./windowFrame", "./windowShell"],
      "compactFrame.tsx": ["./Popup", "./windowFrame", "./windowShell", "./windowLoading"],
      "windowFrame.tsx": ["./Popup", "./compactFrame"],
    };
    for (const [name, modules] of Object.entries(forbidden)) {
      const imports = importsOf(popupUi(name));
      expect(imports.length, name).toBeGreaterThan(0);
      expect(
        imports.filter((path) => modules.includes(path)),
        name,
      ).toEqual([]);
    }
  });

  it("knows nothing of the hosts in popup-ui", () => {
    const hostImports = readdirSync(join(PACKAGES, "popup-ui/src"), {
      recursive: true,
      encoding: "utf8",
    })
      .filter((name) => /\.tsx?$/.test(name))
      .flatMap((name) => importsOf(popupUi(name)).map((path) => `${name}: ${path}`))
      .filter((entry) => /@lurkloot\/(app-ui|extension|cli|core)\b|wxt|\.\.\/\.\.\//.test(entry));
    expect(hostImports).toEqual([]);
    const requests = readdirSync(join(PACKAGES, "popup-ui/src"))
      .filter((name) => /\.tsx?$/.test(name))
      .filter((name) => /["'`]\/v1\//.test(popupUi(name)));
    expect(requests).toEqual([]);
  });

  it("draws both window hosts through Popup's windowFrame", () => {
    for (const path of ["extension/entrypoints/app/main.tsx", "app-ui/src/App.tsx"]) {
      expect(read(path), path).toMatch(/<Popup\b[\s\S]*?windowFrame=/);
    }
  });
});

const localStorageStub = { getItem: () => null, setItem: () => undefined };
