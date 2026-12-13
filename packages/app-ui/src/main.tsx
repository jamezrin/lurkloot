import { createRoot } from "react-dom/client";
import "./styles.css";
import { appPreferences } from "./preferences";
import { createControlPlaneClient, sessionTokenStore } from "./api";
import { App } from "./App";
import { storageOrMemory } from "./browserStorage";
import { loadAppCatalogs } from "./i18n";
import { createTokenPromptBridge } from "./tokenPrompt";

const session = storageOrMemory(() => sessionStorage);
const tokens = createTokenPromptBridge();
const client = createControlPlaneClient({
  tokenStore: sessionTokenStore(session),
  promptToken: tokens.prompt,
});
const local = appPreferences(storageOrMemory(() => localStorage));
const uiLanguage = navigator.language;
const catalogs = await loadAppCatalogs(local.language(), uiLanguage);

createRoot(document.getElementById("root")!).render(
  <App
    client={client}
    subscribeTokenRequests={tokens.subscribe}
    initialCatalogs={catalogs}
    preferences={local}
    uiLanguage={uiLanguage}
  />,
);
