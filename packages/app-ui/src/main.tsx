import { createRoot } from "react-dom/client";
import "./styles.css";
import { appPreferences } from "./preferences";
import { createControlPlaneClient, sessionTokenStore } from "./api";
import { App } from "./App";
import { storageOrMemory } from "./browserStorage";
import { loadAppCatalogs } from "./i18n";
import { createTokenPromptBridge } from "./tokenPrompt";
import { createWebLoginApi } from "./webLogin";

const session = storageOrMemory(() => sessionStorage);
const tokens = createTokenPromptBridge();
const tokenStore = sessionTokenStore(session);
const client = createControlPlaneClient({ tokenStore, promptToken: tokens.prompt });
const webLogin = createWebLoginApi();
// Signing out ends the session cookie and forgets a token this tab was given,
// then starts over at the sign-in.
const signOut = () => {
  void webLogin.signOut().finally(() => {
    tokenStore.clear();
    window.location.reload();
  });
};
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
    webLogin={webLogin}
    onSignOut={signOut}
  />,
);
