import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const PACKAGES = join(__dirname, "../..");
// Everything a popup, an app tab or the app UI draws.
const ROOTS = [
  "ui/src",
  "app-ui/src",
  "extension/entrypoints",
  "extension/src",
  "extension/public",
];

// While any animation runs, the browser draws the window 60 times a second, however small
// the thing that moves is. These windows stay open for hours, so an endless animation may
// only be there while something the user waits for is under way, and has to go when it ends.
// For a mark that stays, use one that runs a few times and rests, like `lurk-live-dot`.
const ALLOWED: Record<string, string> = {
  "ui/src/styles.css: infinite": "lurk-mark-turning: a window that loads, never while it asks",
  "ui/src/Popup.tsx: animate-spin": "the refresh button, until its answer comes",
  "ui/src/drops.tsx: animate-spin": "the refresh button, until its answer comes",
  "ui/src/statusStrip.tsx: animate-spin": "the search for another channel",
  "app-ui/src/accounts/AddAccount.tsx: animate-spin": "cancelling a sign-in",
  "app-ui/src/accounts/AccountsView.tsx: animate-spin": "pausing or resuming every account",
};

const ENDLESS = [
  // CSS, Tailwind's arbitrary values (animate-[glow_2s_infinite]) and inline styles.
  /(?<![a-z])infinite(?![a-z])/gi,
  // Tailwind's own animations, every one of them endless.
  /\banimate-(?:spin|ping|pulse|bounce)\b/g,
  // Motion and the Web Animations API.
  /\b(?:repeat|iterations|iterationCount|animationIterationCount)\s*[:=]\s*\{?\s*["']?(?:Infinity|Number\.POSITIVE_INFINITY)\b/g,
  // SVG's own animations.
  /\brepeat(?:Count|Dur)\s*=\s*\{?\s*["'`]indefinite["'`]/g,
  // A progress bar without a value moves until it gets one.
  /<progress\b(?!(?:[^>"']|"[^"]*"|'[^']*')*\svalue\s*=)/g,
];

// A quoted text, which stays and may have comment marks in it, or a comment. The two
// slashes of a bare address are none.
const QUOTED_OR_COMMENT =
  /(?<quoted>"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|(?<!:)\/\/.*$/gm;

function endlessAnimations(source: string): string[] {
  const code = source.replace(QUOTED_OR_COMMENT, (_, quoted?: string) => quoted ?? "");
  return ENDLESS.flatMap((pattern) => [...code.matchAll(pattern)].map(([found]) => found));
}

describe("endless animations", () => {
  it("are only on the spinners of work that ends", () => {
    const found = ROOTS.flatMap((root) =>
      readdirSync(join(PACKAGES, root), { recursive: true, encoding: "utf8" })
        .filter((path) => /\.(?:tsx?|css|html|svg)$/.test(path))
        .map((path) => join(PACKAGES, root, path)),
    ).flatMap((file) =>
      endlessAnimations(readFileSync(file, "utf8")).map(
        (animation) => `${relative(PACKAGES, file).replaceAll("\\", "/")}: ${animation}`,
      ),
    );
    // Sorted and with repeats, so a second one in the same file fails as well.
    expect(found.sort()).toEqual(Object.keys(ALLOWED).sort());
  });

  it.each([
    [".dot { animation: glow 2s linear infinite; }", "infinite"],
    [".dot { animation-iteration-count: infinite; }", "infinite"],
    ['<i className="h-1 animate-pulse" />', "animate-pulse"],
    ['<i className="animate-[glow_2s_infinite]" />', "infinite"],
    ["<motion.i transition={{ repeat: Infinity }} />", "repeat: Infinity"],
    ["node.animate(frames, { iterations: Infinity })", "iterations: Infinity"],
    [
      "node.animate(frames, { iterations: Number.POSITIVE_INFINITY })",
      "iterations: Number.POSITIVE_INFINITY",
    ],
    ['<animate dur="2s" repeatCount="indefinite" />', 'repeatCount="indefinite"'],
    ['<animate dur="2s" repeatCount={"indefinite"} />', 'repeatCount={"indefinite"'],
    ["<animate dur='2s' repeatDur={ 'indefinite' } />", "repeatDur={ 'indefinite'"],
    ["<progress max={3} />", "<progress"],
    ['<progress aria-label="The value = unknown" />', "<progress"],
    [
      'const all = "https://example.test/*";\n<i className="animate-spin" />\n/* */',
      "animate-spin",
    ],
    [
      'draw(); // see https://example.test/*\n<i className="animate-spin" />\n/* */',
      "animate-spin",
    ],
    [
      ".dot { background: url(https://example.test/a.png); animation: glow 2s infinite; }",
      "infinite",
    ],
  ])("are seen in %s", (source, animation) => {
    expect(endlessAnimations(source)).toEqual([animation]);
  });

  it.each([
    ".dot { animation: glow 2s ease-out 3; }",
    "/* never infinite */",
    "  // not animate-pulse",
    "rest(); // not animate-pulse",
    "it's /* never infinite */ here",
    "<progress value={1} max={3} />",
    '<progress aria-label="Done" value="1" />',
    "Math.min(nextExpiry ?? Infinity, limit)",
  ])("are not seen in %s", (source) => {
    expect(endlessAnimations(source)).toEqual([]);
  });
});
