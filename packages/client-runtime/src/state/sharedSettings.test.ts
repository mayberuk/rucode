<<<<<<< HEAD
import {
  DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
=======
>>>>>>> refs/upstream-sync/pin
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";

<<<<<<< HEAD
import { filterSharedServerPatch, splitSharedServerPatch } from "./sharedSettings.ts";
=======
import type { ProjectGroup } from "./projectGrouping.ts";
import { isSettingsConfigPending, isSettingsScopeConfigPending } from "./sharedSettings.ts";
>>>>>>> refs/upstream-sync/pin

const ready = { connection: { phase: "connected" as const }, serverConfig: {} };
const awaitingConfig = { connection: { phase: "connected" as const }, serverConfig: null };
const connecting = { connection: { phase: "connecting" as const }, serverConfig: null };
const offline = { connection: { phase: "offline" as const }, serverConfig: null };

describe("isSettingsConfigPending", () => {
  it("waits while an environment is connecting or its config is arriving, unless one is ready", () => {
    expect(isSettingsConfigPending([offline, connecting])).toBe(true);
    expect(isSettingsConfigPending([awaitingConfig])).toBe(true);
    expect(isSettingsConfigPending([connecting, ready])).toBe(false);
    expect(isSettingsConfigPending([offline])).toBe(false);
  });
});

describe("isSettingsScopeConfigPending", () => {
  const local = EnvironmentId.make("local");
  const remote = EnvironmentId.make("remote");
  const environments = [
    [local, connecting],
    [remote, ready],
  ] as const;
  const projectGroups = [
    { key: "app", members: [{ project: { environmentId: local } }] },
  ] as unknown as ProjectGroup[];

  it("a selected project waits for its own environments even when another is ready", () => {
    expect(
      isSettingsScopeConfigPending(environments, {
        selectedIds: null,
        selectedProjectKey: null,
        projectGroups,
      }),
    ).toBe(false);
    expect(
      isSettingsScopeConfigPending(environments, {
        selectedIds: null,
        selectedProjectKey: "app",
        projectGroups,
      }),
    ).toBe(true);
    expect(
      isSettingsScopeConfigPending(environments, {
        selectedIds: new Set([remote]),
        selectedProjectKey: "app",
        projectGroups,
      }),
    ).toBe(false);
  });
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
