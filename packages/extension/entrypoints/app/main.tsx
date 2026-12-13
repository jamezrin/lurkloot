import { readSidebar } from "@lurkloot/shared/preferences";
import { createRoot } from "react-dom/client";
import { Popup } from "@lurkloot/ui";
import "@lurkloot/ui/fonts.css";
import "@lurkloot/ui/styles.css";
import "@lurkloot/ui/window.css";
import { migrateSidebar } from "../../src/core/preferences";
import { appTabWindowFrame } from "../../src/core/appTab";
import { createExtensionPageAdapter } from "../../src/core/extensionPageAdapter";

// The app tab the toolbar popup's Open in tab action opens: the same views in
// the window frame, filling a browser tab the user can size as they like.
const adapter = createExtensionPageAdapter();
void migrateSidebar(adapter).then(async () => {
  const initialSidebar = await readSidebar(adapter);
  createRoot(document.getElementById("root")!).render(
    <Popup adapter={adapter} windowFrame={appTabWindowFrame(initialSidebar)} />,
  );
});
