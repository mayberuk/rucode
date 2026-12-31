import "~/index.css";
import type { AccountPoolBook } from "@t3tools/contracts/accountPools";
import type { AccountSwitchRecord } from "@t3tools/contracts/accountSwitching";
import { AccountKey, AccountPoolKey } from "@t3tools/contracts/accounts";
import { EnvironmentId, ThreadId, RunId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { it, expect } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { AccountMoveMarker } from "./AccountMoveMarker";

const environmentId = EnvironmentId.make("laptop"),
  stamp = { by: environmentId, at: 1 };
const home = AccountKey.make("home"),
  work = AccountKey.make("corp");
const book: AccountPoolBook = {
  version: 1,
  pools: [],
  memberships: [],
  instances: [],
  machineDefaults: [],
  accounts: [home, work].map((key) => ({
    key,
    provider: "codex",
    kind: "plan",
    owner: key === home ? "personal" : "org:acme",
    existence: { removed: false, stamp },
    settings: { name: key === home ? "Home" : "Acme", icon: "house", color: "#aaaaaa", stamp },
  })),
};
const record: AccountSwitchRecord = {
  switchId: "move",
  environmentId,
  threadId: ThreadId.make("t"),
  runId: RunId.make("run"),
  threadTitle: null,
  provider: "codex",
  poolKey: AccountPoolKey.make("pool"),
  fromAccountKey: home,
  toAccountKey: work,
  fromInstanceId: ProviderInstanceId.make("a"),
  toInstanceId: ProviderInstanceId.make("b"),
  at: DateTime.makeUnsafe(0),
  reason: "pinned",
  trigger: null,
  method: "nativeResume",
  contextTokens: null,
  compactedFromTokens: null,
  savedMinutes: null,
  firstTurnCacheWriteTokens: null,
  settledAt: null,
};
it.each([
  [
    { crossedOwner: true, cause: "picked", method: "summaryHandoff" },
    "Moved from Home to Acme, a company account",
    "You picked an account for this thread.",
  ],
  [
    { cause: "poolChanged", method: "summaryHandoff" },
    "Moved from Home to Acme, with a summary of this thread",
    "This thread changed pools.",
  ],
  [
    { reason: "limited" },
    "Continued on Acme · Home ran out mid-turn",
    "The previous account reached its limit.",
  ],
] as const)("opens the move for %s with the accounts and cause", async (fields, line, why) => {
  const summary = "method" in fields ? "The remaining work is to run the tests." : null;
  await using screen = await render(
    <AccountMoveMarker
      record={{ ...record, ...fields }}
      book={book}
      summary={summary}
      account={null}
    />,
  );
  await screen.getByText(line, { exact: true }).click();
  await expect.element(page.getByText(why, { exact: true })).toBeVisible();
  expect(document.querySelector("time")?.getAttribute("datetime")).toBe("1970-01-01T00:00:00.000Z");
  for (const text of ["Home", "Acme", ...(summary ? [summary] : [])])
    await expect.element(page.getByText(text, { exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: /Pin to|Use Home/ }))
    .not.toBeInTheDocument();
});
