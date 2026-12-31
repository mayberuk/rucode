import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { AccountRegistrySnapshot } from "./accounts.ts";

const decodeSnapshot = Schema.decodeUnknownSync(Schema.toCodecJson(AccountRegistrySnapshot));
const account = {
  key: "claudeAgent:0123456789abcdef:none",
  provider: "claudeAgent",
  organizationId: null,
  planKind: "individual",
  plan: "max",
  scope: "personal",
  label: "Main",
  icon: "house",
  color: "#9a5bd8",
  poolOverride: null,
  createdAt: "2026-12-18T10:00:00.000Z",
  updatedAt: "2026-12-19T11:00:00.000Z",
};
const pool = {
  key: "claudeAgent:personal",
  provider: "claudeAgent",
  scope: "personal",
  organizationId: null,
  name: "Pro",
  nameUpdatedAt: "2026-12-19T12:00:00.000Z",
  accountKeys: [account.key],
};
const signIn = {
  instanceId: "claudeAgent_account_1",
  accountKey: account.key,
  origin: "addAccount",
  status: "expiring",
  mismatchKind: null,
  observedAccountKey: account.key,
  loginExpiresAt: "2026-12-21T00:00:00.000Z",
  boundaryOverride: false,
  eligibleForAutomatic: true,
  checkedAt: "2026-12-19T13:00:00.000Z",
};
const snapshot = {
  environmentId: "devbox-biruk",
  machineScope: "any",
  accounts: [account],
  pools: [pool],
  signIns: [signIn],
};

describe("AccountRegistrySnapshot", () => {
  it.each([{}, { hasPools: true }])(
    "decodes accounts, pools and sign-ins from JSON with %j",
    (capabilities) => {
      expect(decodeSnapshot({ ...snapshot, ...capabilities })).toEqual({
        ...snapshot,
        ...capabilities,
        accounts: [
          {
            ...account,
            createdAt: DateTime.makeUnsafe("2026-12-18T10:00:00.000Z"),
            updatedAt: DateTime.makeUnsafe("2026-12-19T11:00:00.000Z"),
          },
        ],
        pools: [{ ...pool, nameUpdatedAt: DateTime.makeUnsafe("2026-12-19T12:00:00.000Z") }],
        signIns: [
          {
            ...signIn,
            loginExpiresAt: DateTime.makeUnsafe("2026-12-21T00:00:00.000Z"),
            checkedAt: DateTime.makeUnsafe("2026-12-19T13:00:00.000Z"),
          },
        ],
      });
    },
  );

  it.each([
    ["upper-case colour", { color: "#9A5BD8" }],
    ["short colour", { color: "#9a5" }],
    ["long colour", { color: "#9a5bd8ff" }],
    ["non-hex colour", { color: "#9g5bd8" }],
    ["colour without a hash", { color: "9a5bd8" }],
    ["text before the colour", { color: "x#9a5bd8" }],
    ["unknown icon", { icon: "default" }],
    ["41-character label", { label: "a".repeat(41) }],
    ["empty label", { label: "" }],
    ["untrimmed label", { label: " Main " }],
  ])("rejects an account with %s", (_, field) => {
    expect(() => decodeSnapshot({ ...snapshot, accounts: [{ ...account, ...field }] })).toThrow();
  });

  it.each([
    ["a 1-character label", "A"],
    ["a 40-character label", "a".repeat(40)],
    ["a null label", null],
  ])("accepts %s", (_, label) => {
    const decoded = decodeSnapshot({ ...snapshot, accounts: [{ ...account, label }] });
    expect(decoded.accounts.map((entry) => entry.label)).toEqual([label]);
  });

  it("rejects an unknown sign-in status", () => {
    expect(() =>
      decodeSnapshot({ ...snapshot, signIns: [{ ...signIn, status: "pending" }] }),
    ).toThrow();
  });
});
