import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  AccountKeepAmount,
  AccountPoolEdit,
  AccountPoolError,
  AccountPoolSnapshot,
  COMPANY_BACKUP_KEEP,
  DEFAULT_KEEP,
} from "./accountPools.ts";
import { PROJECT_SCOPED_SERVER_SETTING_KEYS, ProjectSettingsOverrides } from "./settings.ts";

const encodeOverrides = Schema.encodeSync(ProjectSettingsOverrides);
const decodeOverrides = Schema.decodeSync(ProjectSettingsOverrides);
const encodeEdit = Schema.encodeSync(AccountPoolEdit);
const decodeEdit = Schema.decodeUnknownSync(AccountPoolEdit);

describe("account pool storage", () => {
  it("accepts the whole percent boundaries and fractional daily credit", () => {
    const decode = Schema.decodeUnknownSync(AccountKeepAmount);
    expect(DEFAULT_KEEP).toEqual({ _tag: "percent", left: 2 });
    expect(COMPANY_BACKUP_KEEP).toEqual({ _tag: "percent", left: 30 });
    for (const left of [0, 95]) {
      expect(decode({ _tag: "percent", left })).toEqual({ _tag: "percent", left });
    }
    for (const left of [-1, 1.5, 96]) {
      expect(() => decode({ _tag: "percent", left })).toThrow();
    }
    const credit = { _tag: "dollarsPerDay", dollars: 2.5 };
    expect(decode(credit)).toEqual(credit);
    expect(() => decode({ ...credit, dollars: -1 })).toThrow();
  });

  it("accepts a project pool for one provider without requiring the other", () => {
    expect(PROJECT_SCOPED_SERVER_SETTING_KEYS).toContain("accountPools");
    for (const accountPools of [{ codex: "p" }, { claudeAgent: "another" }]) {
      const entry = { accountPools };
      expect(encodeOverrides(decodeOverrides(entry))).toStrictEqual(entry);
    }
    expect(decodeOverrides({})).toStrictEqual({});
  });

  it.each(["ready", "readOnly", "converting", "notConverted", "undone"])(
    "round-trips a %s snapshot and setup homes",
    (state) => {
      const codec = Schema.toCodecJson(AccountPoolSnapshot);
      const snapshot = {
        state,
        book: {
          version: 1,
          accounts: [],
          pools: [],
          memberships: [],
          machineDefaults: [],
          instances: [],
        },
        conversion:
          state === "notConverted"
            ? null
            : {
                at: 100,
                notes: ["note"],
                canUndo: true,
                dismissed: false,
                setupHomes: ["claude_home"],
                future: 1,
              },
      };
      expect(Schema.encodeSync(codec)(Schema.decodeSync(codec)(snapshot))).toStrictEqual(snapshot);
    },
  );

  it.each([
    "crossingNotAccepted",
    "poolNotFound",
    "accountNotFound",
    "replacementRequired",
    "providerMismatch",
    "personRequired",
    "stillSignedIn",
    "bookReadOnly",
    "nothingToUndo",
  ])("carries the %s refusal to the client", (reason) => {
    const codec = Schema.toCodecJson(AccountPoolError);
    const error = { _tag: "AccountPoolError", reason, message: reason };
    expect(Schema.encodeSync(codec)(Schema.decodeSync(codec)(error))).toStrictEqual(error);
  });

  const member = { poolId: "p", accountKey: "a" };
  const keep = { _tag: "percent", left: 4 };
  it.each([
    { _tag: "createPool", poolId: "p", provider: "codex", name: "Home" },
    { _tag: "renamePool", poolId: "p", name: "Other" },
    { _tag: "setPoolSwitch", poolId: "p", switchAutomatically: false },
    { _tag: "setPoolKeep", poolId: "p", keep },
    { _tag: "deletePool", poolId: "p", replacementPoolId: "q", crossingAccepted: true },
    { _tag: "addMember", ...member, backup: true, keep, crossingAccepted: true },
    { _tag: "removeMember", ...member },
    { _tag: "setMemberBackup", ...member, backup: false },
    { _tag: "reorderBackup", poolId: "p", accountKeys: ["b", "a"] },
    { _tag: "setMemberKeep", ...member, keep: null },
    { _tag: "setMachineDefault", poolId: "p", environmentId: "desk", provider: "codex" },
    { _tag: "updateAccount", accountKey: "a", name: "Plan", icon: "house", color: "#abcdef" },
    { _tag: "removeAccount", accountKey: "a" },
  ])("preserves the $_tag edit payload", (edit) => {
    expect(encodeEdit(decodeEdit(edit))).toStrictEqual(edit);
  });
});
