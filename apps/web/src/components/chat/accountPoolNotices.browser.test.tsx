import "~/index.css";
import { AccountKey, AccountPoolKey, EnvironmentId, type AccountRunWait } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { ComposerBannerStack } from "./ComposerBannerStack";
import { accountPoolBannerItem } from "./accountPoolNotices";

const home = AccountKey.make("home"),
  spare = AccountKey.make("spare");
const waiting = {
  environmentId: EnvironmentId.make("laptop"),
  poolId: AccountPoolKey.make("personal"),
  useLast: null,
};
const wait: AccountRunWait = { accountKey: home, until: null, reason: "limit", canSpendKept: true };
const useLast = { _tag: "useLast", accountKey: home, percent: 2 } as const;
function setup(banner: Parameters<typeof accountPoolBannerItem>[0]) {
  const onChange = vi.fn(),
    onCompact = vi.fn(),
    onManage = vi.fn(),
    onRetry = vi.fn();
  const item = accountPoolBannerItem(banner, {
    accountName: (key) => {
      expect([home, spare]).toContain(key);
      return key === home ? "Home" : "Spare";
    },
    machine: "Laptop",
    pool: "Personal",
    onChange,
    onCompact,
    onManage,

    onRetry,
    disabled: false,
    time: () => "7:39 AM",
    chooseAccount: null,
  });
  return {
    onChange,
    onCompact,
    onManage,

    onRetry,
    view: <ComposerBannerStack items={item ? [item] : []} />,
  };
}
it("spends only the held amount on the account with a reserve", async () => {
  const { view, onChange } = setup({
    ...waiting,
    _tag: "poolAtLimit",
    actions: ["chooseAccount"],
    wait: { ...wait, accountKey: spare },
    useLast,
  });
  await using screen = await render(view);
  await expect
    .element(
      screen.getByText("Every account in Personal is at its limit or down to the amount it keeps"),
    )
    .toBeVisible();
  await screen.getByRole("button", { name: "Use Home's last 2%" }).click();
  expect(onChange.mock.calls).toEqual([
    [{ choice: { _tag: "picked", accountKey: home, spendKept: true } }],
  ]);
});
it("offers no override with nothing in reserve", async () => {
  const { view } = setup({
    ...waiting,
    _tag: "poolAtLimit",
    actions: ["chooseAccount"],
    wait: { ...wait, canSpendKept: false },
  });
  await using screen = await render(view);
  await expect.element(screen.getByText("Every account in Personal is at its limit")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: /Use .*last/ })).not.toBeInTheDocument();
});
it("offers to shorten before moving without changing the account", async () => {
  const { view, onCompact, onChange } = setup({
    _tag: "nextTurnMoves",
    from: home,
    to: spare,
    percent: 2,
    cause: "keepReached",
    useLast,
    shorten: { message: "/compact", estimatedTokens: 200000 },
  });
  await using screen = await render(view);
  await expect
    .element(screen.getByText("Home is down to 2% · next turn runs on Spare"))
    .toBeVisible();
  await expect
    .element(
      screen.getByText(
        "Moving reloads this long conversation on Spare. Shortening it first uses less.",
      ),
    )
    .toBeVisible();
  await screen.getByRole("button", { name: "Shorten first" }).click();
  expect(onCompact.mock.calls).toEqual([["/compact"]]);
  expect(onChange).not.toHaveBeenCalled();
});
it.each([
  ["limited", "Home is at its limit · next turn runs on Spare", null],
  ["signInLost", "Home is signed out · next turn runs on Spare", null],
  [
    "cacheExpired",
    "Next turn runs on Spare",
    "The account whose week resets soonest runs first. Backup accounts run last.",
  ],
] as const)("says why the next turn moves when the cause is %s", async (cause, title, why) => {
  const { view } = setup({
    _tag: "nextTurnMoves",
    from: home,
    to: spare,
    percent: 40,
    cause,
    useLast: null,
    shorten: null,
  });
  await using screen = await render(view);
  await expect.element(screen.getByText(title, { exact: true })).toBeVisible();
  if (why) await expect.element(screen.getByText(why, { exact: true })).toBeVisible();
});
it("names the account that needs a yes", async () => {
  const { view } = setup({
    ...waiting,
    _tag: "crossingNeedsYes",
    actions: ["chooseAccount"],
    wait: { ...wait, canSpendKept: false, reason: "crossingNeedsYes" },
  });
  await using screen = await render(view);
  await expect
    .element(screen.getByText("This thread needs your yes before it can use Home"))
    .toBeVisible();
});
it("releases a waiting pin into Automatic", async () => {
  const { view, onChange } = setup({
    ...waiting,
    _tag: "pinnedWait",
    actions: ["unpin"],
    wait: { ...wait, canSpendKept: false, reason: "pinnedLimit" },
  });
  await using screen = await render(view);
  await expect.element(screen.getByText("This thread waits for Home")).toBeVisible();
  await screen.getByRole("button", { name: "Unpin" }).click();
  expect(onChange.mock.calls).toEqual([[{ choice: { _tag: "automatic" } }]]);
});
it("names the limit a pinned thread waits on and when it ends", async () => {
  const { view } = setup({
    ...waiting,
    _tag: "pinnedWait",
    actions: ["unpin"],
    wait: { ...wait, canSpendKept: false, reason: "pinnedLimit" },
    blocked: {
      accountKey: home,
      instanceId: null,
      backup: false,
      order: 0,
      keep: { _tag: "percent", left: 2 },
      block: "limited",
      leftPercent: 40,
      resetsAt: null,
      backAt: DateTime.makeUnsafe("2026-12-26T17:00:00Z"),
      limit: { kind: "session", leftPercent: 0, resetsAt: null, state: "reached" },
      verified: true,
    },
  });
  await using screen = await render(view);
  await expect.element(screen.getByText("5-hour limit reached, back 7:39 AM")).toBeVisible();
});
it("offers sign in on the affected machine", async () => {
  const { view, onManage } = setup({
    ...waiting,
    _tag: "noSignIn",
    actions: ["signIn"],
    wait: { ...wait, canSpendKept: false, reason: "signedOut" },
  });
  await using screen = await render(view);
  await expect
    .element(screen.getByText("No account in Personal is signed in on Laptop"))
    .toBeVisible();
  await screen.getByRole("button", { name: "Sign in" }).click();
  expect(onManage.mock.calls).toEqual([[home]]);
});
