import { DEFAULT_KEEP, type PoolBookPool } from "@t3tools/contracts/accountPools";
import { AccountPoolKey } from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { mSource } from "gt-react";
import { expect, it } from "vite-plus/test";

import { poolWarning } from "./addToAccountsDialog.logic";

const stamp = { at: 0, by: EnvironmentId.make("test-machine") };
const pool: PoolBookPool = {
  id: AccountPoolKey.make("test-pool"),
  provider: "claudeAgent",
  existence: { removed: false, replacedBy: null, stamp },
  settings: {
    name: "Shared pool",
    owner: null,
    switchAutomatically: true,
    keep: DEFAULT_KEEP,
    stamp,
  },
};

it.each([
  {
    accountOwner: "org:company",
    poolOwner: "personal",
    expected:
      "Casey's admins may be able to read conversations that move to it, and Shared pool's project memory. Casey may also get usage records for that work.",
  },
  {
    accountOwner: "personal",
    poolOwner: "org:company",
    expected: "Conversations in this pool can run on your personal plan.",
  },
  { accountOwner: "org:company", poolOwner: "org:company", expected: null },
  { accountOwner: "org:company", poolOwner: null, expected: null },
])(
  "checks consent copy for $accountOwner in a $poolOwner pool",
  ({ accountOwner, poolOwner, expected }) => {
    const warning = poolWarning(
      accountOwner,
      { ...pool, settings: { ...pool.settings, owner: poolOwner } },
      "Casey",
      mSource,
    );
    expect(warning === null ? warning : mSource(warning)).toBe(expected);
  },
);
