import { useAtomValue } from "@effect/atom-react";
import {
  accountPoolPageModel,
  type AccountPoolSelection,
} from "@t3tools/client-runtime/state/accountPoolPage";
import { syncPoolBooks } from "@t3tools/client-runtime/state/accountPools";
import { isAtomCommandOutcomeUnknown } from "@t3tools/client-runtime/state/runtime";
import {
  AccountKey,
  AccountPoolKey,
  EnvironmentId,
  ProviderInstanceId,
  WS_METHODS,
  type AccountPoolBook,
  type AccountPoolEdit,
  type AccountPoolSnapshot,
  type AccountSignInStatus,
  UsageReadError,
  type PoolBookAccount,
  type PoolBookPool,
  type UsageAccountReading,
} from "@t3tools/contracts";
import { emptyPoolBook } from "@t3tools/shared/accountPoolBook";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { useState, type ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { cdp, commands, page, userEvent, type Locator } from "vite-plus/test/browser";
import {
  ENVIRONMENT_ID,
  addSecondEnvironment,
  answerRpc,
  installFakeDriver,
  installFakeEnvironment,
} from "../../../../../test/fakeEnvironment";
import { act, render } from "../../../../../test/render";
import "~/index.css";

await installFakeDriver();
const { AccountPoolsPage } = await import("./AccountPoolsPage");
const { openApp, finishTestAfter } = await import("../../../../../test/openApp");
const { accountPools } = await import("~/state/accountPools");
const { useAccountFleet } = await import("~/state/accounts");
const { useAccountFleetWithReadings } = await import("~/state/accountSwitching");
const { refreshUsageRead } = await import("~/state/usageInsights");
const { useAtomCommand } = await import("~/state/use-atom-command");
const { AppAtomRegistryProvider, appAtomRegistry } = await import("~/rpc/atomRegistry");

const laptop = EnvironmentId.make("laptop");
const studio = EnvironmentId.make("studio");
const now = DateTime.makeUnsafe("2026-12-20T12:00:00Z");
const stamp = { at: 10, by: laptop };
const existence = { removed: false, stamp };
const personal = AccountPoolKey.make("A");
const team = AccountPoolKey.make("B");
const tools = AccountPoolKey.make("C");
const main = AccountKey.make("a");
const spare = AccountKey.make("b");
const blue = AccountKey.make("c");
const green = AccountKey.make("d");
const office = AccountKey.make("e");
const pro = AccountKey.make("f");

function account(
  key: AccountKey,
  name: string,
  icon: PoolBookAccount["settings"]["icon"],
  color: string,
): PoolBookAccount {
  return {
    key,
    provider: key === pro ? "codex" : "claudeAgent",
    kind: "plan",
    owner: key === office ? "org:example" : "personal",
    existence,
    settings: { name, icon, color, stamp },
  };
}
function pool(id: AccountPoolKey, name: string): PoolBookPool {
  return {
    id,
    provider: id === tools ? "codex" : "claudeAgent",
    existence: { ...existence, replacedBy: null },
    settings: {
      name,
      owner: id === team ? "org:example" : "personal",
      keep: { _tag: "percent", left: 2 },
      switchAutomatically: true,
      stamp,
    },
  };
}
const book: AccountPoolBook = {
  ...emptyPoolBook(),
  accounts: [
    account(main, "Home", "house", "#9a5bd8"),
    account(spare, "Spare", "leaf", "#1597a6"),
    account(blue, "Blue", "cloud", "#4f7ee0"),
    account(green, "Green", "star", "#438957"),
    account(office, "Acme", "briefcase", "#c2569a"),
    account(pro, "Pro", "zap", "#737a96"),
  ],
  pools: [pool(personal, "Personal"), pool(team, "Work"), pool(tools, "Studio tools")],
  memberships: [main, spare, blue, green, office, pro].map((accountKey, order) => ({
    accountKey,
    poolId: accountKey === office ? team : accountKey === pro ? tools : personal,
    existence: { ...existence, crossingAcceptedAt: null },
    settings: { backup: accountKey === blue || accountKey === green, order, keep: null, stamp },
  })),
  machineDefaults: [
    { environmentId: laptop, provider: "claudeAgent", poolId: personal, stamp },
    { environmentId: studio, provider: "claudeAgent", poolId: team, stamp },
    { environmentId: laptop, provider: "codex", poolId: tools, stamp },
  ],
};
function reading(accountKey: AccountKey, days: number, usedPercent: number): UsageAccountReading {
  const weekly = {
    windowId: "seven_day",
    kind: "weekly" as const,
    label: "Week",
    observedAt: now,
    stale: false,
    usedPercent,
    resetsAt: DateTime.add(now, { days }),
    windowDurationMins: 10080,
    pointsPerHour: null,
    pace: null,
    runsOutAt: null,
    unusedAtResetPercent: null,
  };
  return {
    accountKey,
    providerInstanceIds: [ProviderInstanceId.make(accountKey)],
    activeSessions: 0,
    lastReadingAt: now,
    limitedUntil: null,
    windows: [
      weekly,
      {
        ...weekly,
        kind: "session",
        windowId: "five_hour",
        label: "5 hours",
        windowDurationMins: 300,
        usedPercent: 14,
        resetsAt: DateTime.add(now, { hours: 4 }),
      },
    ],
  };
}
const values = [
  reading(main, 2, 64),
  reading(spare, 4, 21),
  reading(blue, 1, 38),
  reading(green, 3, 5),
  reading(office, 5, 42),
  reading(pro, 4, 18),
];
const input = {
  sync: syncPoolBooks(
    [laptop, studio].map((environmentId) => ({
      environmentId,
      snapshot: { state: "ready", book, conversion: null },
    })),
  ),
  now,
  readings: { _tag: "ready", values },
  signIns: book.accounts.map(
    ({ key }) =>
      ({
        accountKey: key,
        environmentId: key === office ? studio : laptop,
        instanceId: ProviderInstanceId.make(key),
        status: "signedIn",
        origin: "addAccount",
        mismatchKind: null,
        observedAccountKey: key,
        loginExpiresAt: null,
        checkedAt: now,
        boundaryOverride: false,
        eligibleForAutomatic: true,
      }) as const,
  ),
} as const;
const ready = accountPoolPageModel(input);
type Props = ComponentProps<typeof AccountPoolsPage>;
type PageModel = Props["model"];
function unexpected(): never {
  throw new Error("Unexpected action");
}
function Harness({
  initial = null,
  ...props
}: Partial<Props> & { initial?: AccountPoolSelection }) {
  const [selection, setSelection] = useState(initial);
  return (
    <div className="flex h-dvh flex-col bg-background text-foreground">
      <AccountPoolsPage
        model={ready}
        selection={selection}
        onSelect={setSelection}
        machineInfo={(id) => ({
          label: id === laptop ? "Laptop" : "Studio",
          threads: 4,
          scope: "any",
          manageable: true,
        })}
        poolImpact={(id) => {
          expect(id).toBe(personal);
          return { threads: 3, projects: 2, machines: 1 };
        }}
        accountThreads={(key) => {
          expect(key).toBe(main);
          return 7;
        }}
        when={(at) =>
          new Intl.DateTimeFormat("en-GB", {
            day: "numeric",
            month: "short",
            hour: "2-digit",
            minute: "2-digit",
            timeZone: "UTC",
          }).format(DateTime.toEpochMillis(at))
        }
        onEdit={unexpected}
        onRetry={unexpected}
        onAddAccount={unexpected}
        onNewPool={unexpected}
        onSetScope={unexpected}
        onConversion={unexpected}
        {...props}
      />
    </div>
  );
}
const button = (name: string) => page.getByRole("button", { name, exact: true });
const panel = () => page.getByRole("complementary");
const group = (name: string) => page.getByRole("group", { name, exact: true });
const line = (provider = "claudeAgent") =>
  document.querySelector(`path[data-machine="laptop"][data-provider="${provider}"]`);
const order = () =>
  Array.from(group("Personal").element().querySelectorAll("[data-member]"), (row) =>
    row.getAttribute("aria-label"),
  );
const homeOrder = [
  "Home in Personal",
  "Spare in Personal",
  "Blue in Personal",
  "Green in Personal",
];
const move = { _tag: "reorderBackup", poolId: personal, accountKeys: [green, blue] };
const add = {
  _tag: "addMember",
  poolId: personal,
  accountKey: office,
  backup: true,
  keep: { _tag: "percent", left: 30 },
  crossingAccepted: true,
};
const warning =
  "Acme's admins may be able to read conversations that move to it, and Personal's project memory. Acme may also get usage records for that work.";
async function drag(source: Locator, target: Locator) {
  await source.hover();
  await commands.pointerDown();
  try {
    await button("Zoom in").hover();
    await target.hover();
  } finally {
    await commands.pointerUp();
  }
}

it("follows the machine's next usable account, including when the other login has the earlier week", async () => {
  await page.viewport(1280, 800);
  await using screen = await render(<Harness />);
  await expect.element(button("Home in Personal")).toBeVisible();
  expect(order()).toEqual(homeOrder);
  expect(line()?.getAttribute("stroke")).toBe("#9a5bd8");
  expect(line("codex")).toBeNull();
  await button("Studio tools").hover();
  expect(line("codex")?.getAttribute("stroke")).toBe("#737a96");
  await commands.resetPointer();
  expect(line("codex")).toBeNull();
  await button("Laptop").hover();
  expect(line("codex")?.getAttribute("stroke")).toBe("#737a96");
  await button("Laptop").click();
  await commands.resetPointer();
  expect(line("codex")?.getAttribute("stroke")).toBe("#737a96");
  await button("Close").click();
  expect(line("codex")).toBeNull();
  const sooner = accountPoolPageModel({
    ...input,
    readings: {
      _tag: "ready",
      values: [reading(spare, 1, 21), ...values.filter((r) => r.accountKey !== spare)],
    },
  });
  await screen.rerender(<Harness model={sooner} />);
  expect(order()).toEqual([
    "Spare in Personal",
    "Home in Personal",
    "Blue in Personal",
    "Green in Personal",
  ]);
  expect(line()?.getAttribute("stroke")).toBe("#1597a6");
  const firstPath = line()?.getAttribute("d");
  const missing = accountPoolPageModel({
    ...input,
    signIns: input.signIns.map((s) =>
      s.accountKey === main ? { ...s, environmentId: studio } : s,
    ),
  });
  await screen.rerender(<Harness model={missing} />);
  expect(line()?.getAttribute("stroke")).toBe("#1597a6");
  expect(line()?.getAttribute("d")).not.toBe(firstPath);
  await button("List").click();
  await expect.element(button("List")).toHaveAttribute("aria-pressed", "true");
  await expect.element(button("Canvas")).toHaveAttribute("aria-pressed", "false");
  expect(order()).toEqual(homeOrder);
  await expect.element(button("Spare in Personal")).toHaveAttribute("aria-current", "true");
  await expect
    .element(button("Home in Personal").getByText("36% left", { exact: true }))
    .toBeVisible();
  await expect
    .element(button("Home in Personal").getByText("Week resets 22 Dec, 12:00", { exact: true }))
    .toBeVisible();
});

it("pans, fits and zooms the canvas without moving a machine or editing its pool", async () => {
  await page.viewport(1280, 800);
  await using screen = await render(<Harness />);
  await expect.element(button("Laptop")).toBeVisible();
  const bounds = () => button("Laptop").element().getBoundingClientRect();
  const start = bounds();
  await button("Zoom in").click();
  expect(bounds().width).toBeGreaterThan(start.width);
  await button("Fit").click();
  expect(bounds().width).toBeCloseTo(start.width);
  await screen
    .getByRole("group", { name: "Canvas", exact: true })
    .hover({ position: { x: 10, y: 10 } });
  await commands.pointerDown();
  try {
    await button("Laptop").hover();
  } finally {
    await commands.pointerUp();
  }
  expect(bounds().x).toBeGreaterThan(start.x);
  await button("Fit").click();
  expect(bounds().x).toBeCloseTo(start.x);
});

it.each([
  [
    "Choose the pool Laptop uses",
    "Work",
    { _tag: "setMachineDefault", environmentId: laptop, provider: "claudeAgent", poolId: team },
  ],
  [
    "Home in Personal",
    "Backup",
    { _tag: "setMemberBackup", poolId: personal, accountKey: main, backup: true },
  ],
  ["Blue in Personal", "Green in Personal", move],
  [
    "Blue in Personal",
    "Personal",
    { _tag: "setMemberBackup", poolId: personal, accountKey: blue, backup: false },
  ],
] as const)("drag %s onto %s sends exactly one edit", async (source, target, expected) => {
  await page.viewport(1280, 800);
  const edit = vi.fn<(edit: AccountPoolEdit) => void>();
  await using screen = await render(<Harness onEdit={edit} />);
  await drag(
    button(source),
    target === "Backup"
      ? screen
          .getByRole("group", { name: "Personal", exact: true })
          .getByText("Backup", { exact: true })
      : button(target),
  );
  expect(edit.mock.calls).toEqual([[expected]]);
});

it.each([
  ["Home in Personal", "Studio tools"],
  ["Choose the pool Laptop uses", "Studio tools"],
  ["Home in Personal", "Zoom out"],
  ["Choose the pool Laptop uses", "Personal"],
])("returns %s after an invalid drop on %s", async (source, target) => {
  await page.viewport(1280, 800);
  await using screen = await render(<Harness />);
  await expect.element(screen.getByRole("button", { name: source, exact: true })).toBeVisible();
  const start = button(source).element().getBoundingClientRect();
  await drag(button(source), button(target));
  expect(button(source).element().getBoundingClientRect().toJSON()).toEqual(start.toJSON());
  expect(order()).toEqual(homeOrder);
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
});

it("keeps keyboard and pointer backup order identical and disables moves past either end", async () => {
  await page.viewport(1280, 800);
  const edit = vi.fn();
  await using screen = await render(
    <Harness initial={{ _tag: "pool", poolId: personal }} onEdit={edit} />,
  );
  const up = panel().getByRole("button", { name: "Move up" });
  const down = panel().getByRole("button", { name: "Move down" });
  await expect.element(up.first()).toBeDisabled();
  await expect.element(down.last()).toBeDisabled();
  down.first().element().focus();
  await userEvent.keyboard("{Enter}");
  up.last().element().focus();
  await userEvent.keyboard(" ");
  expect(edit.mock.calls).toEqual([[move], [move]]);
  await expect.element(screen.getByText("Home for the next two days")).toBeVisible();
});

async function phone(): Promise<AsyncDisposable> {
  await page.viewport(390, 844);
  const session = cdp();
  await session.send("Emulation.setTouchEmulationEnabled", { enabled: true });
  return {
    async [Symbol.asyncDispose]() {
      await session.send("Emulation.setTouchEmulationEnabled", { enabled: false });
      await page.viewport(1280, 800);
    },
  };
}
async function tap(target: Locator) {
  await expect.element(target).toBeVisible();
  target.element().scrollIntoView({ block: "nearest" });
  const rect = target.element().getBoundingClientRect();
  const x = rect.x + rect.width / 2,
    y = rect.y + rect.height / 2;
  const hit = document.elementFromPoint(x, y);
  expect(target.element().contains(hit)).toBe(true);
  const frame = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
  const session = cdp();
  await session.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: x + frame.left, y: y + frame.top }],
  });
  await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}
function fits(element: Element) {
  const rect = element.getBoundingClientRect();
  expect(rect.left).toBeGreaterThanOrEqual(0);
  expect(rect.right).toBeLessThanOrEqual(window.innerWidth);
  expect(rect.bottom).toBeLessThanOrEqual(window.innerHeight);
  expect(rect.top).toBeGreaterThanOrEqual(0);
  expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth);
}
const sheet = () =>
  page.elementLocator(document.querySelector<HTMLElement>('[data-slot="sheet-popup"]')!);
const dialog = () =>
  page.elementLocator(document.querySelector<HTMLElement>('[data-slot="dialog-popup"]')!);

it("opens all three details from a phone list, moves Backup by tap, closes with Back and with Close", async () => {
  await using _phone = await phone();
  const edit = vi.fn();
  const session = cdp();
  await session.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "reduce" }],
  });
  await using _motion = {
    async [Symbol.asyncDispose]() {
      await session.send("Emulation.setEmulatedMedia", { features: [] });
    },
  };
  const scope = vi.fn();
  const signIn = vi.fn();
  await using screen = await render(
    <Harness onEdit={edit} onSetScope={scope} onAddAccount={signIn} />,
  );
  await expect.element(button("Canvas")).not.toBeInTheDocument();
  expect(order()).toEqual(homeOrder);
  fits(screen.container);
  expect(
    button("Home in Personal").element().getBoundingClientRect().height,
  ).toBeGreaterThanOrEqual(44);
  await tap(button("Personal"));
  await expect.element(page.getByRole("dialog", { name: "Personal" })).toBeVisible();
  fits(sheet().element());
  expect(getComputedStyle(sheet().element()).transitionDuration).toBe("0s");
  for (const name of ["Add account", "Delete pool"]) {
    expect(button(name).element().getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
  }
  await tap(sheet().getByRole("button", { name: "Move up" }).last());
  expect(edit.mock.calls).toEqual([[move]]);
  await act(() => screen.router!.history.back());
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await tap(button("Home in Personal"));
  await expect.element(page.getByRole("dialog", { name: "Home" })).toBeVisible();
  fits(sheet().element());
  await expect.element(sheet().getByRole("heading", { name: "Machines" })).toBeVisible();
  await expect.element(sheet().getByText("86% left")).toBeVisible();
  await expect.element(sheet().getByText("36% left")).toBeVisible();
  await tap(button("Close"));
  await tap(button("Laptop"));
  await expect.element(page.getByRole("dialog", { name: "Laptop" })).toBeVisible();
  fits(sheet().element());
  await sheet().getByRole("combobox", { name: "Claude pool" }).click();
  await page.getByRole("option", { name: "Work", exact: true }).click();
  expect(edit.mock.calls).toEqual([
    [move],
    [{ _tag: "setMachineDefault", environmentId: laptop, provider: "claudeAgent", poolId: team }],
  ]);
  await sheet().getByRole("combobox", { name: "Allowed here" }).click();
  await page.getByRole("option", { name: "Work accounts only" }).click();
  expect(scope.mock.calls).toEqual([[laptop, "work"]]);
  await tap(sheet().getByRole("button", { name: "Sign in to Acme" }));
  expect(signIn.mock.calls).toEqual([[{ accountKey: office, environmentId: laptop }]]);
  await tap(button("Close"));
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
});

it.each([false, true])(
  "warns once before adding a company login, starts at 30%, and leaves cancel untouched (phone %s)",
  async (narrow) => {
    await page.viewport(1280, 800);
    await using _phone = narrow ? await phone() : null;
    const edit = vi.fn();
    await using screen = await render(<Harness onEdit={edit} />);
    const open = async () => {
      if (!narrow) await drag(button("Acme in Work"), button("Personal"));
      else {
        if (!document.querySelector('[data-slot="sheet-popup"]')) await tap(button("Acme in Work"));
        await expect.element(page.getByRole("dialog", { name: "Acme" })).toBeVisible();
        await tap(button("Add Acme to Personal"));
      }
      await expect
        .element(page.getByRole("dialog", { name: "Add Acme to Personal" }))
        .toBeVisible();
      expect(page.getByText(warning, { exact: true }).all()).toHaveLength(1);
      await expect
        .element(dialog().getByRole("switch", { name: "Backup" }))
        .toHaveAttribute("aria-checked", "true");
      await expect.element(dialog().getByText("30% left", { exact: true })).toBeVisible();
    };
    await open();
    await dialog().getByRole("button", { name: "Less" }).click();
    await expect.element(dialog().getByText("29% left", { exact: true })).toBeVisible();
    await dialog().getByRole("button", { name: "Cancel" }).click();
    expect(edit.mock.calls).toEqual([]);
    await open();
    if (narrow) await page.viewport(390, 480);
    fits(dialog().element());
    const submit = dialog().getByRole("button", { name: "Add", exact: true });
    fits(submit.element());
    await submit.click();
    expect(edit.mock.calls).toEqual([[add]]);
    expect(screen.container.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
  },
);

it.each([false, true])(
  "requires a replacement of the same provider and owner and counts what moves (phone %s)",
  async (narrow) => {
    await page.viewport(1280, 800);
    await using _phone = narrow ? await phone() : null;
    const edit = vi.fn();
    const samePersonal = {
      ...book,
      pools: book.pools.map((row) =>
        row.id === team ? { ...row, settings: { ...row.settings, owner: "personal" } } : row,
      ),
    };
    const model = accountPoolPageModel({
      ...input,
      sync: syncPoolBooks(
        [laptop, studio].map((environmentId) => ({
          environmentId,
          snapshot: { state: "ready", book: samePersonal, conversion: null },
        })),
      ),
    });
    await using screen = await render(<Harness model={model} onEdit={edit} />);
    await button("Personal").click();
    await button("Delete pool").click();
    await expect
      .element(
        page.getByText("3 threads, 2 projects, and 1 machine will move to the replacement pool."),
      )
      .toBeVisible();
    const submit = dialog().getByRole("button", { name: "Delete pool" });
    await expect.element(submit).toBeDisabled();
    if (narrow) await page.viewport(390, 480);
    fits(dialog().element());
    fits(submit.element());
    await dialog().getByRole("combobox", { name: "Replacement pool" }).click();
    expect(
      page
        .getByRole("option")
        .all()
        .map((item) => item.element().textContent),
    ).toEqual(["Work"]);
    await page.getByRole("option", { name: "Work" }).click();
    expect(edit.mock.calls).toEqual([]);
    fits(submit.element());
    const cancel = dialog().getByRole("button", { name: "Cancel" });
    await expect.element(cancel).toBeVisible();
    fits(cancel.element());
    await submit.click();
    expect(edit.mock.calls).toEqual([
      [{ _tag: "deletePool", poolId: personal, replacementPoolId: team }],
    ]);
    expect(screen.container.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
  },
);

it.each([tools, personal])("explains why %s has no pool to replace it", async (poolId) => {
  await page.viewport(1280, 800);
  await using screen = await render(<Harness initial={{ _tag: "pool", poolId }} />);
  await expect.element(button("Delete pool")).toBeDisabled();
  await expect
    .element(
      screen.getByText("You need another pool for this provider before you can delete this one."),
    )
    .toBeVisible();
});

it("warns about thread use and offline machines before removal", async () => {
  await page.viewport(1280, 800);
  const edit = vi.fn();
  await using screen = await render(
    <Harness initial={{ _tag: "account", poolId: personal, accountKey: main }} onEdit={edit} />,
  );
  await button("Remove account").click();
  await expect.element(page.getByText("7 threads use this account.")).toBeVisible();
  await expect
    .element(page.getByText("An offline machine will keep using this account until it connects."))
    .toBeVisible();
  expect(edit.mock.calls).toEqual([]);
  await dialog().getByRole("button", { name: "Remove account" }).click();
  expect(edit.mock.calls).toEqual([[{ _tag: "removeAccount", accountKey: main }]]);
  expect(screen.container.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
});

it("shows loading, retry on a missing book and a single way to add the first account", async () => {
  const retry = vi.fn();
  const addAccount = vi.fn();
  const model = (snapshot: "loading" | "failed") =>
    accountPoolPageModel({ ...input, sync: syncPoolBooks([{ environmentId: laptop, snapshot }]) });
  await using screen = await render(<Harness model={model("loading")} />);
  await expect.element(screen.getByText("Loading account pools…")).toBeVisible();
  await screen.rerender(<Harness model={model("failed")} onRetry={retry} />);
  await expect.element(screen.getByText("Could not load account pools.")).toBeVisible();
  await button("Retry").click();
  expect(retry.mock.calls).toEqual([[]]);
  const empty = accountPoolPageModel({
    ...input,
    sync: syncPoolBooks([
      {
        environmentId: laptop,
        snapshot: { state: "ready", book: emptyPoolBook(), conversion: null },
      },
    ]),
  });
  await screen.rerender(<Harness model={empty} onAddAccount={addAccount} />);
  expect(
    screen
      .getByRole("button")
      .all()
      .map((item) => item.element().textContent),
  ).toEqual(["Add account"]);
  await button("Add account").click();
  expect(addAccount.mock.calls).toEqual([[{}]]);
});

it.each([
  [
    { _tag: "failed", reason: "bookReadOnly" },
    "Account pool changes cannot be saved on this machine.",
  ],
  [{ _tag: "unknown" }, "The change may not have been saved."],
] as const)("keeps confirmed settings and offers Retry after $1", async (state, reason) => {
  await page.viewport(1280, 800);
  const edit = vi.fn();
  const retry = vi.fn();
  const ui = (editState?: Props["editState"]) => (
    <Harness
      initial={{ _tag: "pool", poolId: personal }}
      onEdit={edit}
      onRetry={retry}
      editState={editState}
    />
  );
  await using screen = await render(ui());
  const toggle = screen.getByRole("switch", { name: "Switch automatically" });
  await toggle.click();
  expect(edit.mock.calls).toEqual([
    [{ _tag: "setPoolSwitch", poolId: personal, switchAutomatically: false }],
  ]);
  await screen.rerender(ui({ _tag: "pending" }));
  await expect.element(toggle).toBeDisabled();
  await expect.element(screen.getByText("Saving…")).toBeVisible();
  await screen.rerender(ui(state));
  await expect.element(toggle).toHaveAttribute("aria-checked", "true");
  // A second edit would build on an answer nobody has; a refused one is an answer.
  if (state._tag === "unknown") await expect.element(toggle).toBeDisabled();
  else await expect.element(toggle).toBeEnabled();
  await expect.element(screen.getByText(reason)).toBeVisible();
  await button("Retry").click();
  expect(retry.mock.calls).toEqual([[]]);
  const updated = accountPoolPageModel({
    ...input,
    sync: syncPoolBooks([
      {
        environmentId: laptop,
        snapshot: {
          state: "ready",
          conversion: null,
          book: {
            ...book,
            pools: book.pools.map((p) =>
              p.id === personal
                ? { ...p, settings: { ...p.settings, switchAutomatically: false } }
                : p,
            ),
          },
        },
      },
    ]),
  });
  await screen.rerender(<Harness model={updated} initial={{ _tag: "pool", poolId: personal }} />);
  await expect.element(toggle).toHaveAttribute("aria-checked", "false");
  await expect.element(screen.getByText(reason)).not.toBeInTheDocument();
});

it("names a lost login, lets the person retry it, and offers Undo and Dismiss on first open", async () => {
  await page.viewport(720, 800);
  const conversion = vi.fn();
  const signIn = vi.fn();
  const model = accountPoolPageModel({
    ...input,
    sync: syncPoolBooks([
      {
        environmentId: laptop,
        snapshot: {
          state: "ready",
          book,
          conversion: { at: 1, canUndo: true, dismissed: false, notes: [], setupHomes: [] },
        },
      },
    ]),
    signIns: input.signIns.map((s) => (s.accountKey === main ? { ...s, status: "expired" } : s)),
  });
  await using screen = await render(
    <Harness model={model} onConversion={conversion} onAddAccount={signIn} />,
  );
  await expect.element(screen.getByText("Needs attention")).toBeVisible();
  await button("Sign in again on Laptop").click();
  expect(signIn.mock.calls).toEqual([
    [{ accountKey: main, environmentId: laptop, instanceId: ProviderInstanceId.make("a") }],
  ]);
  await button("Undo").click();
  await button("Dismiss").click();
  expect(conversion.mock.calls).toEqual([["undo"], ["dismiss"]]);
});
it("advances past the keep amount at equality and returns to the earlier reset when spending is possible", async () => {
  await page.viewport(1280, 800);
  const withUsage = (used: number) =>
    accountPoolPageModel({
      ...input,
      readings: { _tag: "ready", values: [reading(main, 2, used), ...values.slice(1)] },
    });
  await using screen = await render(<Harness model={withUsage(98)} />);
  await expect.element(button("Home in Personal")).toBeVisible();
  expect(order()).toEqual([
    "Spare in Personal",
    "Home in Personal",
    "Blue in Personal",
    "Green in Personal",
  ]);
  expect(line()?.getAttribute("data-account")).toBe(spare);
  await screen.rerender(<Harness model={withUsage(97)} />);
  expect(order()).toEqual(homeOrder);
  expect(line()?.getAttribute("data-account")).toBe(main);
});

it("does not let a read-only copy send a drag, an edit, or a new sign-in", async () => {
  await page.viewport(1280, 800);
  const model = accountPoolPageModel({
    ...input,
    sync: syncPoolBooks([
      { environmentId: laptop, snapshot: { state: "readOnly", book, conversion: null } },
    ]),
  });
  await using screen = await render(<Harness model={model} />);
  await expect.element(button("Add")).toBeDisabled();
  await drag(button("Home in Personal"), group("Personal").getByText("Backup"));
  await button("Personal").click();
  await expect.element(screen.getByRole("switch", { name: "Switch automatically" })).toBeDisabled();
  await expect.element(button("Delete pool")).toBeDisabled();
});

it("offers new pools and accounts, and edits just the active membership separately from account appearance", async () => {
  await page.viewport(1280, 800);
  const edit = vi.fn();
  const createPool = vi.fn();
  const createAccount = vi.fn();
  await using screen = await render(
    <Harness onEdit={edit} onNewPool={createPool} onAddAccount={createAccount} />,
  );
  await button("Add").click();
  await page.getByRole("menuitem", { name: "New pool" }).click();
  expect(createPool.mock.calls).toEqual([[]]);
  await button("Add").click();
  await page.getByRole("menuitem", { name: "Account" }).click();
  expect(createAccount.mock.calls).toEqual([[{}]]);
  await button("Personal").click();
  await button("More").click();
  await button("Edit name").click();
  await panel().getByRole("textbox").fill("Family");
  await button("Save").click();
  await button("Home in Personal").click();
  await panel().getByRole("switch", { name: "Backup" }).click();
  await button("Less").click();
  await button("Edit name").click();
  await panel().getByRole("textbox").fill("Birch");
  await button("Star").click();
  await button("Save").click();
  await panel().getByRole("button", { name: "Sign out" }).click();
  await expect
    .element(screen.getByText("Sign out of Home on Laptop? Agents running on it there stop."))
    .toBeVisible();
  await button("Cancel").click();
  await button("Remove from Personal").click();
  expect(edit.mock.calls).toEqual([
    [{ _tag: "setPoolKeep", poolId: personal, keep: { _tag: "percent", left: 3 } }],
    [{ _tag: "renamePool", poolId: personal, name: "Family" }],
    [{ _tag: "setMemberBackup", poolId: personal, accountKey: main, backup: true }],
    [
      {
        _tag: "setMemberKeep",
        poolId: personal,
        accountKey: main,
        keep: { _tag: "percent", left: 1 },
      },
    ],
    [{ _tag: "updateAccount", accountKey: main, name: "Birch", icon: "star", color: "#9a5bd8" }],
    [{ _tag: "removeMember", poolId: personal, accountKey: main }],
  ]);
});

it("warns in the other direction and keeps the selected Backup and keep values", async () => {
  await page.viewport(1280, 800);
  const edit = vi.fn();
  await using screen = await render(<Harness onEdit={edit} />);
  await button("Home in Personal").click();
  await button("Add Home to Work").click();
  await expect
    .element(page.getByText("Conversations in this pool can run on your personal plan."))
    .toBeVisible();
  await expect.element(dialog().getByRole("switch")).toHaveAttribute("aria-checked", "false");
  await dialog().getByRole("switch").click();
  await dialog().getByRole("button", { name: "More" }).click();
  await dialog().getByRole("button", { name: "Add", exact: true }).click();
  expect(edit.mock.calls).toEqual([
    [
      {
        _tag: "addMember",
        poolId: team,
        accountKey: main,
        crossingAccepted: true,
        backup: true,
        keep: { _tag: "percent", left: 3 },
      },
    ],
  ]);
  await expect.element(screen.getByRole("complementary")).toBeVisible();
});

it("keeps a long account name and the warning readable with the phone keyboard open", async () => {
  await using _phone = await phone();
  const name = "Cloud Platform Delivery and Operations";
  const model = accountPoolPageModel({
    ...input,
    sync: syncPoolBooks([
      {
        environmentId: laptop,
        snapshot: {
          state: "ready",
          conversion: null,
          book: {
            ...book,
            accounts: book.accounts.map((a) =>
              a.key === office ? { ...a, settings: { ...a.settings, name } } : a,
            ),
          },
        },
      },
    ]),
  });
  await using screen = await render(<Harness model={model} />);
  await tap(button(name + " in Work"));
  await expect.element(page.getByRole("dialog", { name })).toBeVisible();
  await tap(button("Edit name"));
  const viewport = window.visualViewport!;
  using _keyboard = vi.spyOn(viewport, "height", "get").mockReturnValue(480);
  await act(() => {
    viewport.dispatchEvent(new Event("resize"));
  });
  const inputField = sheet().getByRole("textbox");
  await inputField.click();
  fits(inputField.element());
  fits(button("Save").element());
  expect(button("Save").element().getBoundingClientRect().bottom).toBeLessThanOrEqual(480);
  await button("Cancel").click();
  await tap(button("Add " + name + " to Personal"));
  await expect
    .element(page.getByRole("dialog", { name: "Add " + name + " to Personal" }))
    .toBeVisible();
  fits(dialog().element());
  fits(dialog().getByRole("button", { name: "Add", exact: true }).element());
  expect(
    dialog().getByRole("button", { name: "Add", exact: true }).element().getBoundingClientRect()
      .bottom,
  ).toBeLessThanOrEqual(480);
  const alert = dialog().getByRole("alert").element();
  expect(alert.textContent).toBe(
    name +
      "'s admins may be able to read conversations that move to it, and Personal's project memory. " +
      name +
      " may also get usage records for that work.",
  );
  expect(alert.scrollWidth).toBeLessThanOrEqual(alert.clientWidth);
  fits(screen.container);
});
it("can drag the curve itself after zooming, without also firing a port edit", async () => {
  await page.viewport(1280, 800);
  const edit = vi.fn();
  await using screen = await render(<Harness onEdit={edit} />);
  await button("Zoom in").click();
  await expect.element(screen.getByRole("button", { name: "Laptop", exact: true })).toBeVisible();
  const curve = line() as SVGPathElement;
  const point = curve
    .getPointAtLength(curve.getTotalLength() / 2)
    .matrixTransform(curve.getScreenCTM()!);
  expect(document.elementFromPoint(point.x, point.y)?.tagName).toBe("path");
  const canvas = group("Canvas");
  const rect = canvas.element().getBoundingClientRect();
  await canvas.hover({ position: { x: point.x - rect.x, y: point.y - rect.y } });
  await commands.pointerDown();
  try {
    await button("Laptop").hover();
    await button("Work").hover();
  } finally {
    await commands.pointerUp();
  }
  expect(edit.mock.calls).toEqual([
    [{ _tag: "setMachineDefault", environmentId: laptop, provider: "claudeAgent", poolId: team }],
  ]);
});

it("adds to a pool of the same owner directly, and refuses an existing membership", async () => {
  await page.viewport(1280, 800);
  const edit = vi.fn();
  const other = AccountPoolKey.make("another");
  const model = accountPoolPageModel({
    ...input,
    sync: syncPoolBooks([
      {
        environmentId: laptop,
        snapshot: {
          state: "ready",
          conversion: null,
          book: {
            ...book,
            pools: [...book.pools, pool(other, "Other")],
            memberships: [
              ...book.memberships,
              {
                poolId: other,
                accountKey: spare,
                existence: { ...existence, crossingAcceptedAt: null },
                settings: { keep: null, backup: false, order: 0, stamp },
              },
            ],
          },
        },
      },
    ]),
  });
  await using screen = await render(<Harness model={model} onEdit={edit} />);
  await drag(button("Spare in Personal"), button("Other"));
  expect(edit.mock.calls).toEqual([]);
  await drag(button("Home in Personal"), button("Other"));
  expect(edit.mock.calls).toEqual([
    [{ _tag: "addMember", accountKey: main, poolId: other, backup: false }],
  ]);
  await expect.element(screen.getByRole("dialog")).not.toBeInTheDocument();
});

it("starts at the first pool when the canvas overflows and brings keyboard focus back into view", async () => {
  await page.viewport(1120, 640);
  const extra = Array.from({ length: 12 }, (_, i) =>
    pool(AccountPoolKey.make("more" + i), "Team " + i),
  );
  const model = accountPoolPageModel({
    ...input,
    sync: syncPoolBooks([
      {
        environmentId: laptop,
        snapshot: {
          state: "ready",
          conversion: null,
          book: { ...book, pools: [...book.pools, ...extra] },
        },
      },
    ]),
  });
  await using screen = await render(<Harness model={model} />);
  const first = button("Personal");
  await expect.element(first).toBeInTheDocument();
  const canvas = screen.getByRole("group", { name: "Canvas" }).element().getBoundingClientRect();
  expect(first.element().getBoundingClientRect().top).toBeGreaterThanOrEqual(canvas.top);
  const last = button("Team 9");
  await userEvent.keyboard("{Tab}");
  await act(() => {
    last.element().focus();
  });
  expect(last.element()).toBe(document.activeElement);
  const focused = last.element().getBoundingClientRect();
  expect(focused.bottom).toBeLessThanOrEqual(canvas.bottom + 0.5);
  expect(focused.top).toBeGreaterThanOrEqual(canvas.top);
});

it("keeps long pool and account names distinguishable in the phone list", async () => {
  await using _phone = await phone();
  const label = "Distributed Systems and Infrastructure 1";
  const name = "Distributed Systems and Operations North";
  const model = accountPoolPageModel({
    ...input,
    sync: syncPoolBooks([
      {
        environmentId: laptop,
        snapshot: {
          state: "ready",
          conversion: null,
          book: {
            ...book,
            pools: [pool(personal, label)],
            accounts: [account(main, name, "house", "#9a5bd8")],
            memberships: book.memberships.slice(0, 1),
          },
        },
      },
    ]),
  });
  await using screen = await render(<Harness model={model} />);
  for (const text of [label, name, "All machines"]) {
    const el = screen.getByText(text, { exact: true }).element();
    fits(el);
  }
});

it.each([false, true])(
  "never forecasts an account on a machine where it is not signed in (no machine follows %s)",
  async (unfollowed) => {
    await page.viewport(1280, 800);
    const shared: AccountPoolBook = {
      ...book,
      machineDefaults: [laptop, studio].map((environmentId) => ({
        environmentId,
        provider: "claudeAgent",
        poolId: unfollowed ? team : personal,
        stamp,
      })),
    };
    const model = accountPoolPageModel({
      ...input,
      sync: syncPoolBooks(
        [laptop, studio].map((environmentId) => ({
          environmentId,
          snapshot: { state: "ready", book: shared, conversion: null },
        })),
      ),
      signIns: input.signIns
        .filter(({ accountKey }) => accountKey === main || accountKey === spare)
        .map((entry) => ({ ...entry, environmentId: entry.accountKey === main ? laptop : studio })),
    });
    await using _screen = await render(
      <Harness model={model} initial={{ _tag: "pool", poolId: personal }} />,
    );
    for (const name of ["Laptop", "Studio"]) {
      await expect.element(panel().getByRole("heading", { name, exact: true })).toBeVisible();
    }
    const bars = panel()
      .getByRole("img")
      .all()
      .map((bar) => bar.element().getAttribute("aria-label"));
    expect(bars).toHaveLength(2);
    expect(bars[0]).toContain("Home from");
    expect(bars[0]).not.toContain("Spare");
    expect(bars[1]).toContain("Spare from");
    expect(bars[1]).not.toContain("Home");
  },
);

it("shows one unnamed forecast when the machines agree, and says which account runs first", async () => {
  await page.viewport(1280, 800);
  await using _screen = await render(<Harness initial={{ _tag: "pool", poolId: personal }} />);
  await expect
    .element(
      panel().getByText(
        "The account whose week resets soonest runs first. Backup accounts run last.",
      ),
    )
    .toBeVisible();
  expect(panel().getByRole("img").all()).toHaveLength(1);
  await expect
    .element(panel().getByRole("heading", { name: "Laptop", exact: true }))
    .not.toBeInTheDocument();
});

it.each(["expired", "mismatch", "signedOut"] as const)(
  "can sign out a %s sign-in and asks to sign in again",
  async (status) => {
    await page.viewport(1280, 800);
    const model = accountPoolPageModel({
      ...input,
      signIns: input.signIns.map((entry) =>
        entry.accountKey === main ? { ...entry, status } : entry,
      ),
    });
    await using _screen = await render(
      <Harness model={model} initial={{ _tag: "account", poolId: personal, accountKey: main }} />,
    );
    await expect.element(panel().getByRole("button", { name: "Sign out" })).toBeEnabled();
    await expect
      .element(panel().getByRole("button", { name: "Sign in again on Laptop" }))
      .toBeVisible();
    await expect.element(page.getByRole("heading", { name: "Needs attention" })).toBeVisible();
  },
);

it("starts Backup on when a personal account is dropped on a company pool's Backup", async () => {
  await page.viewport(1280, 800);
  const withBackup: AccountPoolBook = {
    ...book,
    memberships: book.memberships.map((row) =>
      row.accountKey === office ? { ...row, settings: { ...row.settings, backup: true } } : row,
    ),
  };
  const model = accountPoolPageModel({
    ...input,
    sync: syncPoolBooks([
      { environmentId: laptop, snapshot: { state: "ready", book: withBackup, conversion: null } },
    ]),
  });
  await using _screen = await render(<Harness model={model} />);
  await drag(button("Home in Personal"), group("Work").getByText("Backup", { exact: true }));
  await expect
    .element(dialog().getByRole("switch", { name: "Backup" }))
    .toHaveAttribute("aria-checked", "true");
});

it("returns an account's own keep amount to the pool's amount", async () => {
  await page.viewport(1280, 800);
  const own: AccountPoolBook = {
    ...book,
    memberships: book.memberships.map((row) =>
      row.accountKey === main
        ? { ...row, settings: { ...row.settings, keep: { _tag: "percent", left: 9 } } }
        : row,
    ),
  };
  const model = accountPoolPageModel({
    ...input,
    sync: syncPoolBooks([
      { environmentId: laptop, snapshot: { state: "ready", book: own, conversion: null } },
    ]),
  });
  const edit = vi.fn();
  await using _screen = await render(
    <Harness
      model={model}
      onEdit={edit}
      initial={{ _tag: "account", poolId: personal, accountKey: main }}
    />,
  );
  await button("Use the pool's amount").click();
  expect(edit.mock.calls).toEqual([
    [{ _tag: "setMemberKeep", poolId: personal, accountKey: main, keep: null }],
  ]);
});

it("leaves no history entry behind when the sheet's account is removed from its pool", async () => {
  await using _phone = await phone();
  const removed = accountPoolPageModel({
    ...input,
    sync: syncPoolBooks([
      {
        environmentId: laptop,
        snapshot: {
          state: "ready",
          conversion: null,
          book: { ...book, memberships: book.memberships.filter((row) => row.accountKey !== main) },
        },
      },
    ]),
  });
  function Removing() {
    const [model, setModel] = useState(ready);
    return <Harness model={model} onEdit={() => setModel(removed)} />;
  }
  await using screen = await render(<Removing />);
  const at = () => screen.router!.history.location.state.__TSR_index;
  const start = at();
  await tap(button("Home in Personal"));
  await expect.element(page.getByRole("dialog", { name: "Home" })).toBeVisible();
  expect(at()).not.toBe(start);
  await button("Remove from Personal").click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await expect.poll(at).toBe(start);
});

const liveBook: AccountPoolBook = {
  ...book,
  machineDefaults: book.machineDefaults.map((d) =>
    d.environmentId === studio ? { ...d, environmentId: ENVIRONMENT_ID } : d,
  ),
};
const readyPools = (held: AccountPoolBook = liveBook): AccountPoolSnapshot => ({
  state: "ready",
  book: held,
  conversion: null,
});

interface LiveOptions {
  readonly status?: readonly [AccountKey, AccountSignInStatus];
  /** Account snapshots wait for this, as when pools arrive first. */
  readonly accounts?: Promise<void>;
  readonly usageFails?: boolean;
}

function liveMachine(
  environmentId: EnvironmentId,
  keys: ReadonlyArray<AccountKey>,
  options: LiveOptions,
  usage: { fails: boolean },
) {
  let latest: AccountPoolSnapshot | null = null;
  let send: ((snapshot: AccountPoolSnapshot) => void) | null = null;
  const answers = {
    [WS_METHODS.usageRead]: () =>
      Effect.suspend(() =>
        usage.fails
          ? Effect.fail(new UsageReadError({ reason: "scanFailed", detail: "The scan failed." }))
          : Effect.succeed({
              asOf: now,
              partial: false,
              machines: [
                { environmentId, label: environmentId, state: "answered", lastSeenAt: now },
              ],
              answers: [
                {
                  environmentId,
                  asOf: now,
                  status: {
                    state: "ready",
                    reason: null,
                    lastIngestAt: null,
                    otelReceiver: "off",
                  },
                  body: { _tag: "accounts", result: values },
                },
              ],
            }),
      ),
    [WS_METHODS.accountsSubscribe]: () =>
      Stream.concat(
        Stream.fromEffect(
          Effect.promise(async () => options.accounts).pipe(
            Effect.as({
              environmentId,
              machineScope: "any",
              accounts: keys.map((key) => ({
                key,
                provider: key === pro ? "codex" : "claudeAgent",
                organizationId: null,
                planKind: "individual",
                plan: "max",
                label: key,
                scope: "personal",
                color: "#9a5bd8",
                icon: "house",
                poolOverride: null,
                createdAt: now,
                updatedAt: now,
              })),
              pools: [],
              signIns: keys.map((accountKey) => ({
                accountKey,
                instanceId: ProviderInstanceId.make(accountKey),
                status: options.status?.[0] === accountKey ? options.status[1] : "signedIn",
                origin: "rucode",
                mismatchKind: null,
                observedAccountKey: accountKey,
                loginExpiresAt: null,
                checkedAt: now,
                boundaryOverride: false,
                eligibleForAutomatic: true,
              })),
            }),
          ),
        ),
        Stream.never,
      ),
    [WS_METHODS.accountsPoolsSubscribe]: () =>
      Stream.callback<AccountPoolSnapshot>((queue) =>
        Effect.sync(() => {
          send = (snapshot) => Queue.offerUnsafe(queue, snapshot);
          if (latest) send(latest);
        }),
      ),
  };
  return {
    answers,
    sendPools(snapshot: AccountPoolSnapshot) {
      latest = snapshot;
      send?.(snapshot);
    },
  };
}

/** The page as the app's own pool, account and usage reads feed it. */
function LivePage() {
  const convertAgain = useAtomCommand(accountPools.convertAgain, {
    reportFailure: false,
    reportDefect: false,
  });
  const sync = useAtomValue(accountPools.fleetAtom);
  const { fleet, manageable } = useAccountFleet();
  const { usage, environmentIds } = useAccountFleetWithReadings();
  const [editState, setEditState] = useState<Props["editState"]>();
  const [held, setHeld] = useState<{ asOf: typeof usage.asOf; model: PageModel }>();
  const model = accountPoolPageModel({
    sync,
    now,
    ...(held ? { previous: held.model } : {}),
    // The chat menu's rule for the state of a usage read.
    readings:
      usage.failedEnvironments.length > 0 && !usage.value
        ? { _tag: "failed" }
        : usage.pending && !usage.value
          ? { _tag: "loading" }
          : { _tag: "ready", values: usage.value ?? [] },
    signIns: fleet.accounts.flatMap((entry) => entry.signIns),
  });
  if (model.state._tag === "ready" && held?.asOf !== usage.asOf) {
    setHeld({ asOf: usage.asOf, model });
  }
  return (
    <Harness
      model={model}
      editState={editState}
      machineInfo={(id) => ({
        label: id === laptop ? "Laptop" : "Studio",
        threads: 4,
        scope: fleet.machines.find((machine) => machine.environmentId === id)?.machineScope ?? null,
        manageable: manageable.has(id),
      })}
      onRetry={() => refreshUsageRead(environmentIds, { _tag: "accounts" })}
      onConversion={() => {
        setEditState({ _tag: "pending" });
        void convertAgain({ environmentId: ENVIRONMENT_ID, input: {} }).then((result) =>
          setEditState(isAtomCommandOutcomeUnknown(result) ? { _tag: "unknown" } : undefined),
        );
      }}
    />
  );
}

/** A connected studio and laptop that send no pools until a test says so. */
async function openLive(options: LiveOptions = {}) {
  await using stack = new AsyncDisposableStack();
  finishTestAfter(stack);
  appAtomRegistry.reset();
  stack.defer(() => appAtomRegistry.reset());
  stack.use(installFakeEnvironment([]));
  const usage = { fails: options.usageFails === true };
  const desk = liveMachine(ENVIRONMENT_ID, [office], options, usage);
  const portable = liveMachine(laptop, [main, spare, blue, green, pro], options, usage);
  for (const [method, handler] of Object.entries(desk.answers)) {
    stack.use(answerRpc(method, handler));
  }
  const app = stack.use(await openApp("/settings/general"));
  const second = stack.use(
    await addSecondEnvironment([], {
      environmentId: laptop,
      label: "Laptop",
      answers: portable.answers,
    }),
  );
  stack.use(
    await render(
      <AppAtomRegistryProvider>
        <LivePage />
      </AppAtomRegistryProvider>,
    ),
  );
  await app.unmount();
  const owned = stack.move();
  return {
    studio: desk,
    laptop: portable,
    usage,
    /** The app's own periodic re-read. */
    readUsageAgain: () => refreshUsageRead([ENVIRONMENT_ID, laptop], { _tag: "accounts" }),
    dropLaptop: second.drop,
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

it("keeps the last line and machine pool offline even if another machine reports a different default", async () => {
  await page.viewport(1280, 800);
  await using live = await openLive();
  live.laptop.sendPools(readyPools());
  live.studio.sendPools(readyPools());
  await expect.poll(() => line()?.getAttribute("stroke")).toBe("#9a5bd8");
  live.dropLaptop();
  live.studio.sendPools(
    readyPools({
      ...liveBook,
      pools: [pool(personal, "Personal"), pool(team, "Office"), pool(tools, "Studio tools")],
      machineDefaults: liveBook.machineDefaults.map((d) =>
        d.poolId === personal ? { ...d, poolId: team } : d,
      ),
    }),
  );
  await expect.element(button("Office")).toBeVisible();
  await expect
    .element(button("Laptop").getByText("Not updated yet", { exact: true }))
    .toBeVisible();
  expect(line()?.getAttribute("stroke")).toBe("#9a5bd8");
  await button("Laptop").click();
  await expect
    .element(panel().getByRole("combobox", { name: "Claude pool" }))
    .toHaveTextContent("Personal");
});

it("shows an offline machine its book pools and unknown sign-ins when opened before any snapshot", async () => {
  await page.viewport(1280, 800);
  await using live = await openLive();
  await expect.element(page.getByText("Loading account pools…")).toBeVisible();
  live.dropLaptop();
  live.studio.sendPools(readyPools());
  await button("Laptop").click();
  await expect
    .element(panel().getByRole("combobox", { name: "Claude pool" }))
    .toHaveTextContent("Personal");
  await expect
    .element(panel().getByRole("combobox", { name: "Codex pool" }))
    .toHaveTextContent("Studio tools");
  await expect
    .element(button("Home in Personal").getByText("Not updated yet", { exact: true }))
    .toBeVisible();
  await expect.element(page.getByText("Not signed in")).not.toBeInTheDocument();
  await button("Personal").click();
  await expect.element(panel().getByText("Not updated yet", { exact: true })).toBeVisible();
  await expect.element(panel().getByText("Nothing for the next two days")).not.toBeInTheDocument();
  await button("Work").click();
  await expect.element(panel().getByRole("button", { name: "Laptop" })).toBeDisabled();
});

it("shows a pending and then a lost answer to converting again, with no second attempt", async () => {
  await page.viewport(1280, 800);
  const answer = Promise.withResolvers<void>();
  using _lost = answerRpc(WS_METHODS.accountsPoolsConvertAgain, () =>
    Effect.promise(() => answer.promise).pipe(
      Effect.andThen(Effect.die(new Error("Connection lost."))),
    ),
  );
  await using live = await openLive();
  const undone = { state: "undone", book: emptyPoolBook(), conversion: null } as const;
  live.laptop.sendPools(undone);
  live.studio.sendPools(undone);
  const again = button("Move accounts into pools again");
  await again.click();
  await expect.element(page.getByText("Saving…")).toBeVisible();
  await expect.element(again).toBeDisabled();
  answer.resolve();
  await expect.element(page.getByText("The change may not have been saved.")).toBeVisible();
  await expect.element(again).toBeDisabled();
  await expect.element(button("Retry")).toBeEnabled();
});

it("calls sign-ins unknown while pools have arrived and accounts have not", async () => {
  await page.viewport(1280, 800);
  const accounts = Promise.withResolvers<void>();
  await using live = await openLive({ accounts: accounts.promise });
  live.laptop.sendPools(readyPools());
  live.studio.sendPools(readyPools());
  await button("Personal").click();
  await expect.element(panel().getByText("Not updated yet", { exact: true })).toBeVisible();
  await expect.element(panel().getByText("Nothing for the next two days")).not.toBeInTheDocument();
  await button("Home in Personal").click();
  await expect
    .element(button("Home in Personal").getByText("Not updated yet", { exact: true }))
    .toBeVisible();
  await expect.element(page.getByText("Not signed in")).not.toBeInTheDocument();
  await expect
    .element(panel().getByRole("button", { name: "Sign in again on Laptop" }))
    .not.toBeInTheDocument();
  accounts.resolve();
  await expect.element(panel().getByRole("button", { name: "Sign out" })).toBeEnabled();
  await expect.element(page.getByText("Not updated yet")).not.toBeInTheDocument();
});

it("offers only sign out for a sign-in that is not checked yet", async () => {
  await page.viewport(1280, 800);
  await using live = await openLive({ status: [main, "unknown"] });
  live.laptop.sendPools(readyPools());
  live.studio.sendPools(readyPools());
  await button("Home in Personal").click();
  await expect.element(panel().getByText("RuCode is checking this account.")).toBeVisible();
  await expect.element(panel().getByRole("button", { name: "Sign out" })).toBeEnabled();
  await expect
    .element(panel().getByRole("button", { name: "Sign in again on Laptop" }))
    .not.toBeInTheDocument();
  await expect
    .element(page.getByRole("heading", { name: "Needs attention" }))
    .not.toBeInTheDocument();
  await expect.element(page.getByText("Not signed in")).not.toBeInTheDocument();
  await button("Laptop").click();
  await expect.element(panel().getByText("Unknown", { exact: true })).toBeVisible();
  await expect
    .element(panel().getByRole("button", { name: "Sign in to Home" }))
    .not.toBeInTheDocument();
});

it("says usage is unavailable when a read-only copy has its pools but no readings", async () => {
  await page.viewport(1280, 800);
  await using live = await openLive({ usageFails: true });
  const readOnly = { state: "readOnly", book: liveBook, conversion: null } as const;
  live.laptop.sendPools(readOnly);
  live.studio.sendPools(readOnly);
  await expect.element(page.getByRole("alert").getByText("Usage unavailable")).toBeVisible();
  await expect
    .element(button("Home in Personal").getByText("Unknown", { exact: true }))
    .toBeInTheDocument();
  await expect.element(button("Retry")).toBeEnabled();
  await expect.element(button("Add")).toBeDisabled();
});

it("keeps the list and masks stale readings until retry succeeds", async () => {
  await page.viewport(1280, 800);
  await using live = await openLive();
  await using _phone = await phone();
  live.laptop.sendPools(readyPools());
  live.studio.sendPools(readyPools());
  const left = () => button("Home in Personal").getByText("36% left", { exact: true });
  await expect.element(left()).toBeVisible();
  live.usage.fails = true;
  live.readUsageAgain();
  await expect
    .element(page.getByRole("alert").getByText("Usage unavailable", { exact: true }))
    .toBeVisible();
  expect(order()).toEqual(homeOrder);
  await expect
    .element(button("Home in Personal").getByText("Unknown", { exact: true }))
    .toBeInTheDocument();
  expect(button("Home in Personal").element().textContent).not.toContain("36%");
  live.usage.fails = false;
  await button("Retry").click();
  await expect.element(left()).toBeVisible();
  await expect.element(button("Retry")).not.toBeInTheDocument();
});
