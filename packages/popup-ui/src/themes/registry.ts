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
  decoration?: "sunset" | "blocks" | "industrial";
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
    "background": "#190f31",
    "surface": "#301945",
    "text": "#ffeafa",
    "accent": "#ff8fc8",
    "rail": "#201035",
    "decoration": "sunset",
  },
  {
    "id": "overworld",
    "name": "Overworld",
    "scheme": "dark",
    "background": "#18241d",
    "surface": "#26362b",
    "text": "#f1f5da",
    "accent": "#a5df70",
    "rail": "#16251a",
    "decoration": "blocks",
  },
  {
    "id": "wasteland",
    "name": "Wasteland",
    "scheme": "dark",
    "background": "#211f1b",
    "surface": "#34302a",
    "text": "#f1e7d4",
    "accent": "#ff9565",
    "rail": "#191713",
    "decoration": "industrial",
  },
];

export interface Preferences {
  mode: Scheme | "system";
  light: string;
  dark: string;
}

export function normalizePreferences(raw: unknown): Preferences {
  const value = raw && typeof raw === "object" ? (raw as Partial<Preferences>) : {};
  const pick = (scheme: Scheme) =>
    themes.find((theme) => theme.scheme === scheme && theme.id === value[scheme])?.id ?? scheme;
  return {
    mode: value.mode === "light" || value.mode === "dark" ? value.mode : "system",
    light: pick("light"),
    dark: pick("dark"),
  };
}

export function resolveTheme(preferences: Preferences, dark: boolean): Theme {
  const scheme = preferences.mode === "system" ? (dark ? "dark" : "light") : preferences.mode;
  return (
    themes.find((theme) => theme.scheme === scheme && theme.id === preferences[scheme])
    ?? themes.find((theme) => theme.id === scheme)!
  );
}
