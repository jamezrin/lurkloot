import { APPEARANCE_KEY as key } from "@lurkloot/shared/preferences";
import React, { useContext, useEffect, useLayoutEffect, useState } from "react";
import { useT } from "../context";
import type { PopupAdapter } from "../types";
import { normalizePreferences, resolveTheme, themes, type Preferences } from "./registry";

const Appearance = React.createContext<{
  preferences: Preferences;
  change: (fields: Partial<Preferences>) => void;
  failed: boolean;
} | null>(null);

export function ThemeProvider({
  adapter,
  root: themeRoot,
  children,
}: {
  adapter: PopupAdapter;
  /** What carries the theme. The document, unless the popup is part of a page. */
  root?: HTMLElement;
  children: React.ReactNode;
}) {
  const [preferences, setPreferences] = useState(() => normalizePreferences(null));
  const [failed, setFailed] = useState(false);
  const [media] = useState(() => globalThis.matchMedia?.("(prefers-color-scheme: dark)"));
  const [dark, setDark] = useState(media?.matches ?? false);
  const revision = React.useRef(0);
  const unsaved = React.useRef<Partial<Preferences>>({});
  const saves = React.useRef(Promise.resolve());
  useEffect(() => {
    const update = () => setDark(media?.matches ?? false);
    media?.addEventListener?.("change", update);
    update();
    return () => media?.removeEventListener?.("change", update);
  }, [media]);
  useEffect(() => {
    let active = true;
    void adapter
      .getStorage(key)
      .then((values) => {
        if (active && !revision.current) setPreferences(normalizePreferences(values[key]));
      })
      .catch(() => {
        if (active && !revision.current) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [adapter]);
  const theme = resolveTheme(preferences, dark);
  useLayoutEffect(() => {
    const root = themeRoot ?? document.documentElement;
    root.dataset.scheme = theme.scheme;
    root.dataset.theme = theme.id;
    const tokens = {
      background: theme.background,
      surface: theme.surface,
      text: theme.text,
      accent: theme.accent,
      rail: theme.rail,
    };
    for (const [name, color] of Object.entries(tokens))
      root.style.setProperty("--theme-" + name, color);
    if (theme.decoration) root.dataset.decoration = theme.decoration;
    return () => {
      delete root.dataset.scheme;
      delete root.dataset.theme;
      delete root.dataset.decoration;
      for (const name of Object.keys(tokens)) root.style.removeProperty("--theme-" + name);
    };
  }, [themeRoot, theme]);
  function change(fields: Partial<Preferences>) {
    const next = { ...preferences, ...fields };
    const version = ++revision.current;
    setPreferences(next);
    saves.current = saves.current
      .then(async () => {
        // Merge at execution time so even an edit queued during a failed
        // write retries just this surface's unconfirmed fields.
        unsaved.current = { ...unsaved.current, ...fields };
        await adapter.patchStorage(key, unsaved.current);
        unsaved.current = {};
        if (version === revision.current) setFailed(false);
      })
      .catch(() => {
        if (version === revision.current) setFailed(true);
      });
  }
  return (
    <Appearance.Provider value={{ preferences, change, failed }}>{children}</Appearance.Provider>
  );
}

export function ThemePicker() {
  const state = useContext(Appearance);
  const t = useT();
  if (!state) return null;
  const { preferences, change, failed } = state;
  const labels = {
    system: t("themeSystem"),
    light: t("themeAlwaysLight"),
    dark: t("themeAlwaysDark"),
  };
  return (
    <div data-tour="themes" className="space-y-2 py-2 text-body text-zinc-900 dark:text-zinc-100">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-label font-semibold">{t("themeMode")}</span>
        <div className="flex rounded-lg bg-zinc-100 p-0.5 dark:bg-zinc-800">
          {(["system", "light", "dark"] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              aria-pressed={preferences.mode === mode}
              onClick={() => change({ mode })}
              className="rounded-md px-2 py-1 aria-pressed:bg-[var(--accent)] aria-pressed:text-[var(--accent-contrast)]"
            >
              {labels[mode]}
            </button>
          ))}
        </div>
      </div>
      {(["light", "dark"] as const).map((scheme) => {
        if (preferences.mode !== "system" && preferences.mode !== scheme) return null;
        const options = themes.filter((theme) => theme.scheme === scheme);
        const selected = options.find((theme) => theme.id === preferences[scheme])!;
        return (
          <details key={scheme} className="rounded-lg border border-zinc-200 dark:border-zinc-700">
            <summary className="cursor-pointer px-3 py-2">
              {t(scheme === "light" ? "themeLight" : "themeDark")}
              <span className="float-end inline-flex items-center gap-2 font-semibold">
                <Swatch theme={selected} />
                {selected.name}
              </span>
            </summary>
            {[false, true].map((immersive) => {
              const group = options.filter((theme) => Boolean(theme.decoration) === immersive);
              if (!group.length) return null;
              return (
                <section key={String(immersive)}>
                  {scheme === "dark" && (
                    <h4 className="px-3 py-1 text-meta font-semibold text-zinc-600 dark:text-zinc-300">
                      {immersive ? t("themeImmersive") : t("themeClassic")}
                    </h4>
                  )}
                  <div className="grid grid-cols-[repeat(auto-fit,minmax(125px,1fr))] gap-1.5 p-2 pt-0">
                    {group.map((theme) => (
                      <button
                        type="button"
                        key={theme.id}
                        aria-pressed={theme === selected}
                        className="flex flex-col items-start gap-1.5 rounded-lg border border-transparent p-2 text-start hover:bg-[var(--accent-soft)] aria-pressed:border-[var(--accent)]"
                        onClick={() => change({ [scheme]: theme.id })}
                      >
                        <span
                          data-art={theme.decoration}
                          className="flex h-12 w-full overflow-hidden rounded border border-zinc-500/30"
                          style={{ background: theme.background }}
                        >
                          <span
                            className="w-1/4 rail-preview"
                            style={{ backgroundColor: theme.rail }}
                          />
                          <span
                            className="sample-panel m-1.5 flex flex-1 flex-col justify-center gap-1 rounded px-2"
                            style={{ background: theme.surface }}
                          >
                            <span
                              className="h-1 w-2/3 rounded"
                              style={{ background: theme.text }}
                            />
                            <span
                              className="sample-fill h-1 w-1/2 rounded"
                              style={{ backgroundColor: theme.accent }}
                            />
                          </span>
                        </span>
                        {theme.name}
                      </button>
                    ))}
                  </div>
                </section>
              );
            })}
          </details>
        );
      })}
      {failed && (
        <span role="alert">
          {t("themeAppearance")} · {t("error")}
        </span>
      )}
    </div>
  );
}

function Swatch({ theme }: { theme: (typeof themes)[number] }) {
  return (
    <span className="flex overflow-hidden rounded-sm border border-zinc-500/40">
      {[theme.background, theme.surface, theme.accent].map((color, index) => (
        <span
          key={["base", "panel", "highlight"][index]}
          className="h-3 w-2"
          style={{ background: color }}
        />
      ))}
    </span>
  );
}
