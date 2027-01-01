import "~/index.css";
import type { AccountRunWait } from "@t3tools/contracts/accountSwitching";
import { AccountKey, AccountPoolKey } from "@t3tools/contracts/accounts";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { ComposerBannerStack } from "./ComposerBannerStack";
import { accountPoolBannerItem } from "./accountPoolNotices";

const home = AccountKey.make("home"),
  spare = AccountKey.make("spare");
const waiting = {
  _tag: "waits",
  poolId: AccountPoolKey.make("personal"),
  pinned: false,
  rows: null,
  useLast: null,
  unpinTo: null,
} as const;
const back = DateTime.makeUnsafe("2026-12-26T17:00:00Z");
const row = (
  accountKey: AccountKey,
  state: "kept" | "reached",
  leftPercent: number,
  backAt: DateTime.Utc | null = back,
) => ({
  accountKey,
  instanceId: null,
  backup: false,
  order: 0,
  keep: { _tag: "percent" as const, left: 2 },
  block: state === "kept" ? ("keepReached" as const) : ("limited" as const),
  leftPercent,
  resetsAt: backAt,
  backAt,
  limit: { kind: "weekly" as const, leftPercent, resetsAt: backAt, state },
  verified: true,
  owner: "personal",
  headroom: null,
});
const kept = {
  limit: { kind: "weekly", leftPercent: 2, resetsAt: back, state: "kept" },
  backAt: back,
  readAt: null,
} as const;
const wait: AccountRunWait = { accountKey: home, until: null, reason: "limit", canSpendKept: true };
const useLast = { _tag: "useLast", accountKey: home, percent: 2 } as const;
function setup(banner: Parameters<typeof accountPoolBannerItem>[0]) {
  const onChange = vi.fn(),
    onCompact = vi.fn(),
    onManage = vi.fn(),
    onSettings = vi.fn(),
    onRetry = vi.fn();
  const item = accountPoolBannerItem(
    banner,
    {
      accountName: (key) => {
        expect([home, spare]).toContain(key);
        return key === home ? "Home" : "Spare";
      },
      machine: "Laptop",
      pool: "Personal",
      now: DateTime.makeUnsafe("2026-12-26T12:00:00Z"),
      onChange,
      onCompact,
      onManage,
      onSettings,
      onRetry,
      disabled: false,
      chooseAccount: null,
    },
    { time: () => "7:39 AM" },
  );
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
    wait: { ...wait, accountKey: spare, until: back },
    rows: [row(home, "kept", 2, null), row(spare, "reached", 0)],
    useLast,
  });
  await using screen = await render(view);
  await expect
    .element(
      screen.getByText(
        "Every account in Personal is paused or at its limit. Spare is back 7:39 AM.",
      ),
    )
    .toBeVisible();
  await expect.element(screen.getByText("Sends when Spare is back, 7:39 AM.")).toBeVisible();
  await screen.getByRole("button", { name: "Use the 2% left on Home" }).click();
  expect(onChange.mock.calls).toEqual([
    [{ choice: { _tag: "picked", accountKey: home, spendKept: true } }],
  ]);
});
it("offers no override with nothing in reserve", async () => {
  const { view } = setup({ ...waiting, wait: { ...wait, canSpendKept: false } });
  await using screen = await render(view);
  await expect
    .element(screen.getByText("Every account in Personal is at its limit."))
    .toBeVisible();
  await expect.element(screen.getByRole("button", { name: /^Use / })).not.toBeInTheDocument();
});
it("offers to shorten before moving without changing the account", async () => {
  const { view, onCompact, onChange } = setup({
    _tag: "nextTurnMoves",
    from: home,
    to: spare,
    state: kept,
    cause: "keepReached",
    useLast,
    shorten: { message: "/compact", estimatedTokens: 200000 },
  });
  await using screen = await render(view);
  await expect
    .element(screen.getByText("Paused with 2% of the week left. Back 7:39 AM."))
    .toBeVisible();
  await expect
    .element(
      screen.getByText(
        "The next turn runs on Spare. Moving reloads this long conversation on Spare. Shortening it first uses less.",
      ),
    )
    .toBeVisible();
  await screen.getByRole("button", { name: "Shorten first" }).click();
  expect(onCompact.mock.calls).toEqual([["/compact"]]);
  expect(onChange).not.toHaveBeenCalled();
});
it("stacks two equal buttons on a phone", async () => {
  await page.viewport(390, 844);
  const { view } = setup({
    _tag: "nextTurnMoves",
    from: home,
    to: spare,
    state: kept,
    cause: "keepReached",
    useLast,
    shorten: { message: "/compact", estimatedTokens: 200000 },
  });
  await using screen = await render(view);
  const boxes = ["Shorten first", "Use the 2% left on Home"].map((name) =>
    screen.getByRole("button", { name }).element().getBoundingClientRect(),
  );
  expect(boxes[0]!.width).toBe(boxes[1]!.width);
  expect(boxes[0]!.height).toBe(boxes[1]!.height);
  expect(boxes[0]!.left).toBe(boxes[1]!.left);
  expect(boxes[1]!.top).toBeGreaterThanOrEqual(boxes[0]!.bottom);
});
it.each([
  ["limited", "limited", "Home is at its limit.", "The next turn runs on Spare."],
  ["signInLost", "signedOut", "Home is not signed in on Laptop.", "The next turn runs on Spare."],
  [
    "cacheExpired",
    null,
    "The next turn runs on Spare.",
    "The account whose week resets soonest runs first. Backup accounts run last.",
  ],
] as const)(
  "says why the next turn moves when the cause is %s",
  async (cause, state, title, why) => {
    const { view } = setup({
      _tag: "nextTurnMoves",
      from: home,
      to: spare,
      state,
      cause,
      useLast: null,
      shorten: null,
    });
    await using screen = await render(view);
    await expect.element(screen.getByText(title, { exact: true })).toBeVisible();
    await expect.element(screen.getByText(why, { exact: true })).toBeVisible();
  },
);
it("names the account that needs an OK", async () => {
  const { view } = setup({
    ...waiting,
    wait: { ...wait, canSpendKept: false, reason: "crossingNeedsYes" },
  });
  await using screen = await render(view);
  await expect
    .element(screen.getByText("This thread needs your OK before it can use Home."))
    .toBeVisible();
});
it("releases a waiting pin into Automatic", async () => {
  const { view, onChange } = setup({
    ...waiting,
    pinned: true,
    rows: [row(home, "reached", 0)],
    wait: { ...wait, canSpendKept: false, reason: "pinnedLimit" },
  });
  await using screen = await render(view);
  await expect.element(screen.getByText("Weekly limit reached. Back 7:39 AM.")).toBeVisible();
  await screen.getByRole("button", { name: "Unpin" }).click();
  expect(onChange.mock.calls).toEqual([[{ choice: { _tag: "automatic" } }]]);
});
it("offers sign in on the affected machine", async () => {
  const { view, onManage } = setup({
    ...waiting,
    wait: { ...wait, canSpendKept: false, reason: "signedOut" },
  });
  await using screen = await render(view);
  await expect
    .element(screen.getByText("No account in Personal is signed in on Laptop."))
    .toBeVisible();
  await expect.element(screen.getByText("Sends after you sign in.")).toBeVisible();
  await screen.getByRole("button", { name: "Sign in" }).click();
  expect(onManage.mock.calls).toEqual([[home]]);
});

it.each([390, 1280])(
  "gives the buttons the text's distance from the edge at %i px",
  async (width) => {
    await page.viewport(width, 844);
    const { view } = setup({
      ...waiting,
      wait: { ...wait, accountKey: spare, until: back },
      rows: [row(home, "kept", 2, null), row(spare, "reached", 0)],
      useLast,
    });
    await using screen = await render(view);
    const title = screen.getByText(/^Every account in Personal/);
    await expect.element(title).toBeVisible();
    const text = title.element().getBoundingClientRect();
    const button = screen
      .getByRole("button", { name: "Use the 2% left on Home" })
      .element()
      .getBoundingClientRect();
    const card = title.element().closest("[data-slot=composer-banner]")!;
    const edge = card.getBoundingClientRect();
    // The card runs on under the composer, which covers this much of it.
    const covered = Number.parseFloat(getComputedStyle(card, "::after").height);
    const inset = text.top - edge.top;
    expect(edge.bottom - covered - button.bottom).toBeGreaterThanOrEqual(inset - 1);
    expect(edge.right - button.right).toBeGreaterThanOrEqual(8);
    expect(button.left).toBeGreaterThanOrEqual(text.left);
  },
);
