import { ClientSettingsSchema, ServerSettings } from "@t3tools/contracts/settings";
import { expect, it } from "vite-plus/test";

import { holdsSecret, isDeviceSetting, SETTING_CLASSES, settingClass } from "./settingsRegistry.ts";

it("lists every settings key", () => {
  const missing = Object.keys(ServerSettings.fields).filter(
    (key) => !Object.hasOwn(SETTING_CLASSES, key),
  );
  expect(missing, `Give these a class in settingsRegistry.ts: ${missing.join(", ")}`).toEqual([]);
});

it.each([
  ["secrets", ["cloudSpeechCredentials", "secretProviders", "textGenerators", "observability"]],
  ["sign-ins and accounts", ["providerInstances", "mcpServers", "dismissedMcpSignIns"]],
  [
    "access for other machines and people",
    [
      "guestSharingEnabled",
      "requireConnectDeviceApproval",
      "enablePreviewTunnel",
      "deviceHosts",
      "linkAddress",
    ],
  ],
  [
    "what agents may do",
    [
      "defaultRuntimeMode",
      "projectSettingsOverrides",
      "codexMcpToolApprovals",
      "enableAgentBrowserAccess",
      "enableAgentDeviceAccess",
      "defaultProjectScripts",
    ],
  ],
  [
    "spending",
    [
      "accountSwitching",
      "autoResumeLimitedThreads",
      "usagePriceOverrides",
      "promptSuggestionsEnabled",
      "suggestProjectActions",
      "continueThreadsAfterServerUpdate",
    ],
  ],
  ["Chief's own permissions", ["chiefThreadId", "phoneQuietHoursEnabled"]],
  [
    "names outside the list",
    ["maySettings", "dailyBudgetUsd", "setAgentMcpServerOff", "constructor", "__proto__"],
  ],
])("needs a yes for %s", (_, keys) => {
  for (const key of keys) expect(settingClass(key), key).toBe("needs-you");
});

it.each(["worktreeCleanup", "storageCleanup", "deleteOldToolCalls", "usageHistoryRetentionDays"])(
  "treats %s, which deletes data, as irreversible",
  (key) => expect(settingClass(key)).toBe("irreversible"),
);

it("never lets a setting that can hold a secret change on its own", () => {
  const secrets = Object.keys(ServerSettings.fields).filter(holdsSecret);
  expect(secrets).toEqual(
    expect.arrayContaining([
      "cloudSpeechCredentials",
      "easDeviceHosts",
      "mcpServers",
      "projectSettingsOverrides",
      "providerInstances",
      "simlockDeviceHosts",
      "sourceControlHosts",
      "textGenerators",
      "usageLimitSources",
    ]),
  );
  for (const key of secrets) expect(settingClass(key), key).toBe("needs-you");
});

it("counts a setting only clients keep as this device's own", () => {
  for (const key of Object.keys(ClientSettingsSchema.fields))
    expect(isDeviceSetting(key), key).toBe(!Object.hasOwn(ServerSettings.fields, key));
  expect(isDeviceSetting("hideTaggedThreads")).toBe(false);
});
