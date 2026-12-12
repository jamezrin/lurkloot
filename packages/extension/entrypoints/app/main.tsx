import { createRoot } from "react-dom/client";
import { Popup } from "@lurkloot/popup-ui";
import "@lurkloot/popup-ui/fonts.css";
import "@lurkloot/popup-ui/styles.css";
import "@lurkloot/popup-ui/window.css";
import { appTabWindowFrame } from "../../src/core/appTab";
import { createExtensionPageAdapter } from "../../src/core/extensionPageAdapter";

// The app tab the toolbar popup's Open in tab action opens: the same views in
// the window frame, filling a browser tab the user can size as they like.
createRoot(document.getElementById("root")!).render(
  <Popup adapter={createExtensionPageAdapter()} windowFrame={appTabWindowFrame(localStorage)} />,
);
