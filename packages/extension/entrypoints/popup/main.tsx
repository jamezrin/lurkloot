import { createRoot } from "react-dom/client";
import "@lurkloot/ui/fonts.css";
import "@lurkloot/ui/styles.css";
import "@lurkloot/ui/popup.css";
import { PopupApp } from "./app";

// Thin extension bootstrap. All popup UI lives in ./app so it can also be
// imported and rendered standalone (with mock data) by the marketing landing
// page. The URL-driven screenshot/promo modes here are used by the capture
// scripts (scripts/store/generate/).
createRoot(document.getElementById("root")!).render(<PopupApp />);
