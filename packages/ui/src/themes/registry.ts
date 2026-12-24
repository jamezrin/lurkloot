import { type PopupScale, popupScaleOf } from "@lurkloot/shared/preferences";

type Scheme = "light" | "dark";
export interface Theme {
  id: string;
  name: string;
  scheme: Scheme;
  background: string;
  surface: string;
  text: string;
  accent: string;
  rail: string;
  decoration?:
    | "sunset"
    | "blocks"
    | "industrial"
    | "scene-radiant"
    | "scene-azeroth"
    | "scene-vault"
    | "scene-panzer"
    | "scene-night-city"
    | "scene-lands-between"
    | "scene-sanctuary"
    | "scene-extraction"
    | "scene-the-rift"
    | "scene-deep-space"
    | "scene-gielinor"
    | "scene-storm-drop"
    | "scene-defuse"
    | "scene-pocket-league";
}

export const themes: readonly Theme[] = [
  {
    "id": "light",
    "name": "Lurkloot Light",
    "scheme": "light",
    "background": "#fafafa",
    "surface": "#ffffff",
    "text": "#09090b",
    "accent": "#0a0a0a",
    "rail": "#0a0a0a",
  },
  {
    "id": "latte",
    "name": "Catppuccin Latte",
    "scheme": "light",
    "background": "#eff1f5",
    "surface": "#e6e9ef",
    "text": "#4c4f69",
    "accent": "#8839ef",
    "rail": "#303446",
  },
  {
    "id": "solarized-light",
    "name": "Solarized Light",
    "scheme": "light",
    "background": "#fdf6e3",
    "surface": "#eee8d5",
    "text": "#475e65",
    "accent": "#006e9c",
    "rail": "#002b36",
  },
  {
    "id": "dark",
    "name": "Lurkloot Dark",
    "scheme": "dark",
    "background": "#09090b",
    "surface": "#111111",
    "text": "#fafafa",
    "accent": "#fafafa",
    "rail": "#0f0f10",
  },
  {
    "id": "nord",
    "name": "Nord",
    "scheme": "dark",
    "background": "#2e3440",
    "surface": "#3b4252",
    "text": "#eceff4",
    "accent": "#88c0d0",
    "rail": "#242933",
  },
  {
    "id": "dracula",
    "name": "Dracula",
    "scheme": "dark",
    "background": "#282a36",
    "surface": "#343746",
    "text": "#f8f8f2",
    "accent": "#bd93f9",
    "rail": "#20212b",
  },
  {
    "id": "mocha",
    "name": "Catppuccin Mocha",
    "scheme": "dark",
    "background": "#1e1e2e",
    "surface": "#29293d",
    "text": "#cdd6f4",
    "accent": "#cba6f7",
    "rail": "#11111b",
  },
  {
    "id": "tokyo-night",
    "name": "Tokyo Night",
    "scheme": "dark",
    "background": "#1a1b26",
    "surface": "#24283b",
    "text": "#c0caf5",
    "accent": "#7aa2f7",
    "rail": "#16161e",
  },
  {
    "id": "gruvbox",
    "name": "Gruvbox",
    "scheme": "dark",
    "background": "#282828",
    "surface": "#3c3836",
    "text": "#ebdbb2",
    "accent": "#fabd2f",
    "rail": "#1d2021",
  },
  {
    "id": "rose-pine",
    "name": "Rosé Pine",
    "scheme": "dark",
    "background": "#191724",
    "surface": "#1f1d2e",
    "text": "#e0def4",
    "accent": "#eb6f92",
    "rail": "#14121e",
  },
  {
    "id": "solarized-dark",
    "name": "Solarized Dark",
    "scheme": "dark",
    "background": "#002b36",
    "surface": "#073642",
    "text": "#b7cece",
    "accent": "#2aaee8",
    "rail": "#00212b",
  },
  {
    "id": "oled",
    "name": "OLED",
    "scheme": "dark",
    "background": "#000000",
    "surface": "#000000",
    "text": "#ffffff",
    "accent": "#ffffff",
    "rail": "#000000",
  },
  {
    "id": "vice-city",
    "name": "Vice City",
    "scheme": "dark",
    "background": "#0b2530",
    "surface": "#143a4a",
    "text": "#fff3e6",
    "accent": "#ff927c",
    "rail": "#082632",
    "decoration": "sunset",
  },
  {
    "id": "overworld",
    "name": "Overworld",
    "scheme": "dark",
    "background": "#241e19",
    "surface": "#393a39",
    "text": "#f4f4f4",
    "accent": "#91dc4b",
    "rail": "#28231f",
    "decoration": "blocks",
  },
  {
    "id": "wasteland",
    "name": "Wasteland",
    "scheme": "dark",
    "background": "#141312",
    "surface": "#252421",
    "text": "#e4dad1",
    "accent": "#ff7961",
    "rail": "#141312",
    "decoration": "industrial",
  },
  {
    "id": "radiant",
    "name": "Radiant",
    "scheme": "dark",
    "background": "#0d1823",
    "surface": "#182b39",
    "text": "#fff8ec",
    "accent": "#ff6875",
    "rail": "#0b1722",
    "decoration": "scene-radiant",
  },
  {
    "id": "azeroth",
    "name": "Azeroth",
    "scheme": "dark",
    "background": "#191410",
    "surface": "#30241a",
    "text": "#fff2ca",
    "accent": "#ffc65a",
    "rail": "#181310",
    "decoration": "scene-azeroth",
  },
  {
    "id": "vault",
    "name": "Vault",
    "scheme": "dark",
    "background": "#06140c",
    "surface": "#0c2517",
    "text": "#d0ffcb",
    "accent": "#7fff88",
    "rail": "#06160d",
    "decoration": "scene-vault",
  },
  {
    "id": "panzer",
    "name": "Panzer",
    "scheme": "dark",
    "background": "#1a1e19",
    "surface": "#30362b",
    "text": "#f0efdc",
    "accent": "#ffc46a",
    "rail": "#151b17",
    "decoration": "scene-panzer",
  },
  {
    "id": "night-city",
    "name": "Night City",
    "scheme": "dark",
    "background": "#090e1e",
    "surface": "#141b30",
    "text": "#f5f6ff",
    "accent": "#fcee0a",
    "rail": "#070d1d",
    "decoration": "scene-night-city",
  },
  {
    "id": "lands-between",
    "name": "The Lands Between",
    "scheme": "dark",
    "background": "#121915",
    "surface": "#222a23",
    "text": "#ece5ce",
    "accent": "#e9ce8d",
    "rail": "#101812",
    "decoration": "scene-lands-between",
  },
  {
    "id": "sanctuary",
    "name": "Sanctuary",
    "scheme": "dark",
    "background": "#170e12",
    "surface": "#2d1a21",
    "text": "#f5e3d3",
    "accent": "#ff8875",
    "rail": "#10090d",
    "decoration": "scene-sanctuary",
  },
  {
    "id": "extraction",
    "name": "Extraction",
    "scheme": "dark",
    "background": "#121513",
    "surface": "#222823",
    "text": "#e5e9d8",
    "accent": "#d6c397",
    "rail": "#111613",
    "decoration": "scene-extraction",
  },
  {
    "id": "the-rift",
    "name": "The Rift",
    "scheme": "dark",
    "background": "#071723",
    "surface": "#0b2836",
    "text": "#f4ecd7",
    "accent": "#e6c17d",
    "rail": "#071623",
    "decoration": "scene-the-rift",
  },
  {
    "id": "deep-space",
    "name": "Deep Space",
    "scheme": "dark",
    "background": "#0d1821",
    "surface": "#1b3040",
    "text": "#e5f8ff",
    "accent": "#9feafa",
    "rail": "#0a1622",
    "decoration": "scene-deep-space",
  },
  {
    "id": "gielinor",
    "name": "Gielinor",
    "scheme": "dark",
    "background": "#241e18",
    "surface": "#41372a",
    "text": "#fff2cf",
    "accent": "#ffda46",
    "rail": "#211a14",
    "decoration": "scene-gielinor",
  },
  {
    "id": "storm-drop",
    "name": "Storm Drop",
    "scheme": "dark",
    "background": "#151b56",
    "surface": "#293e93",
    "text": "#ffffff",
    "accent": "#ffea51",
    "rail": "#152067",
    "decoration": "scene-storm-drop",
  },
  {
    "id": "defuse",
    "name": "Defuse",
    "scheme": "dark",
    "background": "#121b28",
    "surface": "#233348",
    "text": "#f5f6f7",
    "accent": "#ffad39",
    "rail": "#111c2c",
    "decoration": "scene-defuse",
  },
  {
    "id": "pocket-league",
    "name": "Pocket League",
    "scheme": "dark",
    "background": "#172340",
    "surface": "#283c60",
    "text": "#f3faff",
    "accent": "#ffde56",
    "rail": "#152442",
    "decoration": "scene-pocket-league",
  },
];

export interface Preferences {
  mode: Scheme | "system";
  light: string;
  dark: string;
  popupScale: PopupScale;
}

export function normalizePreferences(raw: unknown): Preferences {
  const value = raw && typeof raw === "object" ? (raw as Partial<Preferences>) : {};
  const pick = (scheme: Scheme) =>
    themes.find((theme) => theme.scheme === scheme && theme.id === value[scheme])?.id ?? scheme;
  return {
    mode: value.mode === "light" || value.mode === "dark" ? value.mode : "system",
    light: pick("light"),
    dark: pick("dark"),
    popupScale: popupScaleOf(raw),
  };
}

export function resolveTheme(preferences: Preferences, dark: boolean): Theme {
  const scheme = preferences.mode === "system" ? (dark ? "dark" : "light") : preferences.mode;
  return (
    themes.find((theme) => theme.scheme === scheme && theme.id === preferences[scheme])
    ?? themes.find((theme) => theme.id === scheme)!
  );
}
