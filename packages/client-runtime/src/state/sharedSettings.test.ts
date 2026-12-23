import {
  DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { filterSharedServerPatch, splitSharedServerPatch } from "./sharedSettings.ts";

describe("filterSharedServerPatch", () => {
  it.each(["missing", "disabled", "different-driver", "enabled"] as const)(
    "shares a custom model only when its target provider is enabled (%s)",
    (availability) => {
      const instanceId = ProviderInstanceId.make("codex_personal");
      const selection = {
        instanceId,
        model: "gpt-5.6-luna",
        options: [{ id: "reasoningEffort", value: "low" }],
      };
      const instance = {
        driver: ProviderDriverKind.make(
          availability === "different-driver" ? "claudeAgent" : "codex",
        ),
        enabled: availability !== "disabled",
        config: {},
      };
      const settings = {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: availability === "missing" ? {} : { [instanceId]: instance },
      };
      const patch = { sidebarAutoSettleAfterDays: 7, textGenerationModelSelection: selection };
      const sourceSettings = {
        ...settings,
        providerInstances: {
          [instanceId]: { ...instance, driver: ProviderDriverKind.make("codex"), enabled: true },
        },
      };
      expect(filterSharedServerPatch(patch, settings, sourceSettings)).toEqual(
        availability === "enabled" ? patch : { sidebarAutoSettleAfterDays: 7 },
      );
    },
  );
});

describe("splitSharedServerPatch", () => {
  it("sends the account switching rules to every connected environment", () => {
    const accountSwitching = { ...DEFAULT_ACCOUNT_SWITCHING_SETTINGS, automatic: false };
    const { sharedPatch, localPatch } = splitSharedServerPatch({
      accountSwitching,
      usageHistoryRetentionDays: 30,
    });
    expect(sharedPatch).toStrictEqual({ accountSwitching });
    expect(localPatch).toStrictEqual({ usageHistoryRetentionDays: 30 });
    // A target whose settings are unknown still receives the rules.
    expect(filterSharedServerPatch(sharedPatch)).toStrictEqual({ accountSwitching });
    expect(filterSharedServerPatch(sharedPatch, DEFAULT_SERVER_SETTINGS)).toStrictEqual({
      accountSwitching,
    });
  });
});
