import { SETTING_SCOPES } from "@lurkloot/shared/settingScopes";
import { describe, expect, it } from "vitest";
import { cliAcceptedSettingPaths } from "../src/settings";

describe("setting scopes in the CLI", () => {
  const firstSegments = [...new Set(cliAcceptedSettingPaths().map((path) => path.split(".")[0]))];

  it("gives every accepted setting a scope", () => {
    for (const key of firstSegments) {
      if (key === "enabledLogLevels") continue;
      expect(Object.hasOwn(SETTING_SCOPES, key), key).toBe(true);
    }
  });

  it("accepts no setting the CLI pins", () => {
    for (const key of firstSegments) {
      if (key === "enabledLogLevels") continue;
      expect(SETTING_SCOPES[key as keyof typeof SETTING_SCOPES], key).not.toBe("extension");
    }
  });
});
