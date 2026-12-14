import type React from "react";

/** A group of settings a host adds to General (PopupWindowFrame.settingsGroups):
 * settings the host keeps itself, outside ExtensionSettings. Its keys are in
 * the shared catalogs, so search reads them like any other entry. */
export interface PopupHostSettingsGroup {
  id: string;
  titleKey: string;
  descriptionKey?: string;
  entries: ReadonlyArray<{
    id: string;
    titleKey: string;
    descriptionKey: string;
    searchKeys?: readonly string[];
    render(): React.ReactNode;
  }>;
}
