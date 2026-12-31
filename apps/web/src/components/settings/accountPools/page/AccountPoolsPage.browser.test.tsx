import {
  accountPoolPageModel,
  type AccountPoolSelection,
} from "@t3tools/client-runtime/state/accountPoolPage";
import { syncPoolBooks } from "@t3tools/client-runtime/state/accountPools";
import type { AccountPoolBook, AccountPoolEdit } from "@t3tools/contracts/accountPools";
import { AccountPoolKey } from "@t3tools/contracts/accounts";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { emptyPoolBook } from "@t3tools/shared/accountPoolBook";
import * as DateTime from "effect/DateTime";
import { useState, type ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { cdp, commands, page, userEvent, type Locator } from "vite-plus/test/browser";

import { act, render } from "../../../../../test/render";
import "~/index.css";
import { AccountPoolsPage } from "./AccountPoolsPage";
import { fits, phone, tap } from "../testkit/phone";
import {
  account,
  blue,
  book,
  existence,
  green,
  laptop,
  main,
  now,
  office,
  personal,
  pool,
  pro,
  reading,
  spare,
  stamp,
  studio,
  team,
  tools,
  values,
} from "../testkit/pools";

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
          scope: "any",
          manageable: true,
        })}
        poolImpact={(id) => {
          expect(id).toBe(personal);
          return { threads: 3, projects: 2 };
        }}
        accountThreads={(key) => {
          expect(key).toBe(main);
          return 7;
        }}
        words={{
          time: (at) =>
            new Intl.DateTimeFormat("en-GB", {
              day: "numeric",
              month: "short",
              hour: "2-digit",
              minute: "2-digit",
              timeZone: "UTC",
            }).format(DateTime.toEpochMillis(at)),
        }}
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
  expect(line("codex")?.getAttribute("stroke")).toBe("#737a96");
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
  await expect.element(button("Map")).toHaveAttribute("aria-pressed", "false");
  expect(order()).toEqual(homeOrder);
  await expect.element(button("Spare in Personal")).toHaveAttribute("aria-current", "true");
  await expect
    .element(button("Home in Personal").getByText("Week: 36% left", { exact: true }))
    .toBeVisible();
  await expect
    .element(button("Home in Personal").getByText("resets 22 Dec, 12:00", { exact: true }))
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
    .getByRole("group", { name: "Map", exact: true })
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
  // Within the map, because hovering its zoom buttons can scroll the page.
  const placeInMap = () =>
    button(source).element().getBoundingClientRect().top -
    group("Map").element().getBoundingClientRect().top;
  const start = placeInMap();
  await drag(button(source), button(target));
  expect(placeInMap()).toBeCloseTo(start);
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
  await expect.element(button("Map")).not.toBeInTheDocument();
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
  await expect.element(sheet().getByText("5 hours: 86% left", { exact: true })).toBeVisible();
  await expect.element(sheet().getByText("Week: 36% left", { exact: true })).toBeVisible();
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
        await tap(sheet().getByRole("button", { name: "Add to another pool" }));
        await page.getByRole("menuitem", { name: "Personal", exact: true }).click();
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
    await expect.element(page.getByRole("option", { name: "Work" })).toBeVisible();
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

it.each([
  [tools, "First make another Codex pool with a personal account in it."],
  [personal, "First make another Claude pool with a personal account in it."],
  [team, "First make another Claude pool with an account from the same company as Acme in it."],
])("says which pool %s needs before it can be deleted", async (poolId, step) => {
  await page.viewport(1280, 800);
  await using screen = await render(<Harness initial={{ _tag: "pool", poolId }} />);
  await expect.element(button("Delete pool")).toBeDisabled();
  await expect.element(screen.getByText(step, { exact: false })).toBeVisible();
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
  await expect.element(screen.getByText("Loading accounts…")).toBeVisible();
  await screen.rerender(<Harness model={model("failed")} onRetry={retry} />);
  await expect.element(screen.getByText("Could not load accounts.")).toBeVisible();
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
  const attention = screen.getByRole("heading", { name: "Needs attention" });
  await expect.element(attention).toBeVisible();
  expect(attention.element().nextElementSibling?.textContent).toBe(
    "Home is not signed in on Laptop.Sign in",
  );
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
  await page.getByRole("menuitem", { name: "New account" }).click();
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
  await button("Add to another pool").click();
  await page.getByRole("menuitem", { name: "Work", exact: true }).click();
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
  await tap(sheet().getByRole("button", { name: "Add to another pool" }));
  await page.getByRole("menuitem", { name: "Personal", exact: true }).click();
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
  const canvas = group("Map");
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
  const canvas = screen.getByRole("group", { name: "Map" }).element().getBoundingClientRect();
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
  for (const text of [label, name, "Used by Laptop"]) {
    const element = screen.getByText(text, { exact: true }).last().element();
    fits(element);
    expect(element.scrollHeight).toBeLessThanOrEqual(element.clientHeight);
  }
  const top = (text: string | RegExp) =>
    screen.getByText(text).last().element().getBoundingClientRect().top;
  const bottom = (text: string) =>
    screen.getByText(text, { exact: true }).last().element().getBoundingClientRect().bottom;
  expect(top("Used by Laptop")).toBeGreaterThanOrEqual(bottom(label));
  expect(top(/% left$/)).toBeGreaterThanOrEqual(bottom(name));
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

it("keeps accounts a machine may not use out of its next account and its forecast", async () => {
  await page.viewport(1280, 800);
  const model = accountPoolPageModel({
    ...input,
    signIns: input.signIns.map((entry) => ({
      ...entry,
      boundaryOverride: entry.accountKey === spare,
    })),
  });
  await using _screen = await render(
    <Harness
      model={model}
      machineInfo={(id) => ({
        label: id === laptop ? "Laptop" : "Studio",
        scope: "work",
        manageable: true,
      })}
    />,
  );
  await expect.element(button("Laptop")).toBeVisible();
  expect(line()?.getAttribute("stroke")).toBe("#1597a6");
  await button("Personal").click();
  await expect.element(panel().getByRole("img")).toBeVisible();
  const forecast = panel().getByRole("img").element().getAttribute("aria-label");
  expect(forecast).toContain("Spare from");
  expect(forecast).not.toContain("Home");
});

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
  await button("Use the pool's 2%").click();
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

const withSession = (key: typeof main, usedPercent: number) =>
  values.map((entry) =>
    entry.accountKey === key
      ? {
          ...entry,
          windows: entry.windows.map((window) =>
            window.kind === "session" ? { ...window, usedPercent } : window,
          ),
        }
      : entry,
  );

it.each(["Map", "List"])(
  "names the 5-hour limit that blocks an account and when it ends, in the %s and the details",
  async (view) => {
    await page.viewport(1280, 800);
    const model = accountPoolPageModel({
      ...input,
      readings: { _tag: "ready", values: withSession(main, 100) },
    });
    await using _screen = await render(<Harness model={model} />);
    await button(view).click();
    const row = button("Home in Personal");
    await expect.element(row.getByText("At 5-hour limit", { exact: true })).toBeVisible();
    await expect.element(row.getByText("back 20 Dec, 16:00", { exact: true })).toBeVisible();
    await row.click();
    await expect
      .element(panel().getByText("5-hour limit reached. Back 20 Dec, 16:00."))
      .toBeVisible();
  },
);

it("keeps the line to a used-up pool, and says when a machine has no pool", async () => {
  await page.viewport(1280, 800);
  const usedUp = accountPoolPageModel({
    ...input,
    readings: { _tag: "ready", values: withSession(pro, 100) },
  });
  await using screen = await render(<Harness model={usedUp} />);
  await expect.element(group("Map").getByText("No account can run", { exact: true })).toBeVisible();
  expect(line("codex")?.getAttribute("data-state")).toBe("stuck");
  const unchosen = accountPoolPageModel({
    ...input,
    sync: syncPoolBooks([
      {
        environmentId: laptop,
        snapshot: {
          state: "ready",
          conversion: null,
          book: {
            ...book,
            machineDefaults: book.machineDefaults.filter((row) => row.provider !== "codex"),
          },
        },
      },
    ]),
  });
  await screen.rerender(<Harness model={unchosen} />);
  await expect.element(group("Map").getByText("No pool chosen")).toBeVisible();
  expect(line("codex")).toBeNull();
});

it.each([
  ["offline", "Offline"],
  ["loading", "Loading…"],
  ["olderVersion", "Needs an update"],
] as const)("tells a machine that is %s from the other states", async (snapshot, words) => {
  await using _phone = await phone();
  const model = accountPoolPageModel({
    ...input,
    sync: syncPoolBooks([
      { environmentId: laptop, snapshot: { state: "ready", book, conversion: null } },
      { environmentId: studio, snapshot },
    ]),
  });
  await using _screen = await render(<Harness model={model} />);
  await expect.element(page.getByText(words, { exact: true }).first()).toBeVisible();
});

it("fits the longest names and their actions on a phone", async () => {
  await using _phone = await phone();
  const long = "Engagement experiments and open research";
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
            pools: book.pools.map((p) =>
              p.id === personal ? { ...p, settings: { ...p.settings, name: long } } : p,
            ),
            accounts: book.accounts.map((a) =>
              a.key === main ? { ...a, settings: { ...a.settings, name: long } } : a,
            ),
          },
        },
      },
    ]),
    signIns: input.signIns.map((s) => (s.accountKey === main ? { ...s, status: "expired" } : s)),
  });
  await using screen = await render(
    <Harness
      model={model}
      machineInfo={() => ({
        label: "Northwind managed laptop in the Lisbon office",
        scope: "any",
        manageable: true,
      })}
    />,
  );
  const signIn = screen.getByRole("button", { name: /^Sign in again on/ });
  await expect.element(signIn).toBeVisible();
  for (const element of screen.container.querySelectorAll("button, h2, h3, h4, p")) {
    expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth + 1);
    const rect = element.getBoundingClientRect();
    expect(rect.right, element.outerHTML.slice(0, 500)).toBeLessThanOrEqual(window.innerWidth);
  }
  await tap(screen.getByRole("button", { name: `${long} in ${long}`, exact: true }));
  await expect.element(sheet().getByRole("button", { name: `Remove from ${long}` })).toBeVisible();
  const edge = sheet().element().getBoundingClientRect();
  for (const control of sheet().element().querySelectorAll("button, [role=switch]")) {
    expect(control.getBoundingClientRect().right, control.outerHTML).toBeLessThanOrEqual(
      edge.right,
    );
  }
});

const without = (provider: string): AccountPoolBook => ({
  ...book,
  machineDefaults: book.machineDefaults.filter((row) => row.provider !== provider),
});
const machineRow = (name: string) => page.getByRole("button", { name, exact: true });

it("says in the List what each machine's new Claude and Codex threads start on", async () => {
  await page.viewport(1280, 800);
  const model = accountPoolPageModel({
    ...input,
    sync: syncPoolBooks([
      {
        environmentId: laptop,
        snapshot: { state: "ready", book: without("codex"), conversion: null },
      },
      { environmentId: studio, snapshot: "offline" },
    ]),
  });
  await using _screen = await render(<Harness model={model} />);
  await button("List").click();
  await expect.element(page.getByRole("heading", { name: "Machines" })).toBeVisible();
  await expect.element(page.getByRole("heading", { name: "Pools" })).toBeVisible();
  await expect
    .element(machineRow("Laptop"))
    .toHaveAccessibleDescription(/New Claude threads on Laptop start on Home, in Personal\./);
  await expect.element(page.getByText("No pool chosen", { exact: true }).first()).toBeVisible();
  await expect.element(page.getByText("Offline", { exact: true })).toBeVisible();
});

it("does not claim an offline machine has no pool when it never said which it uses", async () => {
  await page.viewport(1280, 800);
  const model = accountPoolPageModel({
    ...input,
    sync: syncPoolBooks([
      {
        environmentId: laptop,
        snapshot: { state: "ready", book: { ...book, machineDefaults: [] }, conversion: null },
      },
      { environmentId: studio, snapshot: "offline" },
    ]),
  });
  await using _screen = await render(
    <Harness model={model} initial={{ _tag: "machine", environmentId: studio }} />,
  );
  await expect.element(panel().getByText("Studio is offline.", { exact: false })).toBeVisible();
  await expect.element(panel().getByText("No pool chosen")).not.toBeInTheDocument();
});

it("gives a used-up pool's reason in place of its forecast", async () => {
  await page.viewport(1280, 800);
  const model = accountPoolPageModel({
    ...input,
    readings: { _tag: "ready", values: withSession(pro, 100) },
  });
  await using _screen = await render(
    <Harness model={model} initial={{ _tag: "pool", poolId: tools }} />,
  );
  await expect
    .element(
      panel().getByText(
        "Every account in Studio tools is at its limit. Pro is back 20 Dec, 16:00.",
      ),
    )
    .toBeVisible();
  expect(panel().getByRole("img").all()).toHaveLength(0);
});

it("lists only the machines that use a pool, and says when none does", async () => {
  await page.viewport(1280, 800);
  const model = accountPoolPageModel({
    ...input,
    sync: syncPoolBooks(
      [laptop, studio].map((environmentId) => ({
        environmentId,
        snapshot: { state: "ready", book: without("codex"), conversion: null },
      })),
    ),
  });
  await using _screen = await render(
    <Harness model={model} initial={{ _tag: "pool", poolId: team }} />,
  );
  await expect.element(panel().getByText("Studio", { exact: true })).toBeVisible();
  await expect.element(panel().getByText("Laptop", { exact: true })).not.toBeInTheDocument();
  expect(panel().getByRole("combobox").all()).toHaveLength(0);
  await button("Studio tools").click();
  await expect.element(panel().getByText("No machine uses this pool.")).toBeVisible();
});

it("ends the account's pool section with Remove, and spaces the pool's settings like it", async () => {
  await page.viewport(1280, 800);
  await using screen = await render(
    <Harness
      model={accountPoolPageModel(input)}
      initial={{ _tag: "account", poolId: personal, accountKey: main }}
    />,
  );
  const gap = (first: Element, second: Element) =>
    second.getBoundingClientRect().top - first.getBoundingClientRect().bottom;
  const toggle = (name: string) =>
    panel().getByRole("switch", { name }).element().closest("label")!;
  const keep = () => panel().getByRole("group", { name: "Keep at least" }).element();
  const remove = panel().getByRole("button", { name: "Remove from Personal" });
  await expect.element(remove).toBeVisible();
  const section = remove.element().closest("section")!;
  expect(gap(keep(), remove.element())).toBeGreaterThan(0);
  expect(remove.element().getBoundingClientRect().left).toBeCloseTo(
    section.querySelector("h4")!.getBoundingClientRect().left,
    0,
  );
  const normal = gap(toggle("Backup"), keep());
  expect(normal).toBeGreaterThan(0);
  await screen.rerender(
    <Harness
      key="pool"
      model={accountPoolPageModel(input)}
      initial={{ _tag: "pool", poolId: personal }}
    />,
  );
  await expect.element(panel().getByRole("switch", { name: "Switch automatically" })).toBeVisible();
  expect(gap(toggle("Switch automatically"), keep())).toBe(normal);
});
