import {
  AccountKey,
  AccountPoolKey,
  DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
  EnvironmentId,
  ProviderInstanceId,
  type AccountPool,
  type AccountRegistryEntry,
  type AccountRegistrySnapshot,
  type AccountSignIn,
  type MachineAccountScope,
  type UsageAccountReading,
} from "@t3tools/contracts";
import { mergeAccountFleet } from "@t3tools/shared/accountRegistry";
import { AUTOMATIC_SWITCHING_PROVIDERS } from "@t3tools/shared/accountSwitching";
import * as DateTime from "effect/DateTime";
import { useState } from "react";
import { commands, page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import "../../index.css";
import { AccountsCanvas, CANVAS_POSITIONS_STORAGE_KEY, type CanvasMachine } from "./AccountsCanvas";
import type { CanvasFocus } from "./accountsCanvas.logic";
import type { AddAccountMode } from "./addAccountDialog.logic";
import { poolGroups } from "./accountsSettings.logic";

const devboxBiruk = EnvironmentId.make("devbox-biruk");
const devboxWork = EnvironmentId.make("devbox-work");
const macBook = EnvironmentId.make("macbook");
const ORGANIZATION_ID = "org-7f3a91";
const personalClaude = AccountPoolKey.make("claudeAgent:personal");
const workClaude = AccountPoolKey.make(`claudeAgent:org:${ORGANIZATION_ID}`);
const personalCodex = AccountPoolKey.make("codex:personal");
const mainKey = AccountKey.make("claudeAgent:1111111111111111:none");
const spareKey = AccountKey.make("claudeAgent:2222222222222222:none");
const workKey = AccountKey.make(`claudeAgent:3333333333333333:${ORGANIZATION_ID}`);
const proKey = AccountKey.make("codex:6666666666666666:none");
const plusKey = AccountKey.make("codex:7777777777777777:none");
const NOW = Date.parse("2026-12-17T14:05:00Z");
const HOUR = 3_600_000;
const at = (offsetMs: number) => DateTime.makeUnsafe(NOW + offsetMs);

function entry(overrides: Partial<AccountRegistryEntry> & Pick<AccountRegistryEntry, "key">) {
  return {
    provider: "claudeAgent",
    organizationId: null,
    planKind: "individual",
    plan: "max",
    scope: "personal",
    label: null,
    icon: "house",
    color: "#9a5bd8",
    poolOverride: null,
    createdAt: DateTime.makeUnsafe("2026-12-01T10:00:00Z"),
    updatedAt: DateTime.makeUnsafe("2026-12-01T10:00:00Z"),
    ...overrides,
  } satisfies AccountRegistryEntry;
}
const main = entry({ key: mainKey, label: "Main" });
const spare = entry({
  key: spareKey,
  label: "Spare",
  icon: "leaf",
  color: "#4f7ee0",
  createdAt: DateTime.makeUnsafe("2026-12-02T10:00:00Z"),
});
const work = entry({
  key: workKey,
  organizationId: ORGANIZATION_ID,
  planKind: "organization",
  plan: "team",
  scope: "work",
  label: "Work",
  icon: "briefcase",
  color: "#c2569a",
});
const pro = entry({
  key: proKey,
  provider: "codex",
  plan: "pro",
  label: "Pro",
  icon: "zap",
  color: "#1597a6",
});
const plus = entry({
  key: plusKey,
  provider: "codex",
  plan: "plus",
  label: "Plus",
  icon: "feather",
  color: "#737a96",
  createdAt: DateTime.makeUnsafe("2026-12-03T10:00:00Z"),
});

function signIn(
  accountKey: AccountKey,
  instance: string,
  status: AccountSignIn["status"] = "signedIn",
  overrides: Partial<AccountSignIn> = {},
): AccountSignIn {
  return {
    instanceId: ProviderInstanceId.make(instance),
    accountKey,
    origin: "adopted",
    status,
    mismatchKind: null,
    observedAccountKey: accountKey,
    loginExpiresAt: null,
    boundaryOverride: false,
    eligibleForAutomatic: status === "signedIn" || status === "expiring",
    checkedAt: null,
    ...overrides,
  };
}
function pool(key: AccountPoolKey, accountKeys: ReadonlyArray<AccountKey>): AccountPool {
  return {
    key,
    provider: key.startsWith("codex") ? "codex" : "claudeAgent",
    scope: key.includes(":org:") ? "work" : "personal",
    organizationId: key.includes(":org:") ? ORGANIZATION_ID : null,
    name: null,
    nameUpdatedAt: null,
    accountKeys,
  };
}

function snapshots(
  workScope: MachineAccountScope,
  plusSignedIn: boolean,
): AccountRegistrySnapshot[] {
  return [
    {
      environmentId: devboxBiruk,
      machineScope: "personal",
      accounts: [main, spare, pro, plus],
      pools: [pool(personalClaude, [mainKey, spareKey]), pool(personalCodex, [proKey, plusKey])],
      signIns: [
        signIn(mainKey, "claudeAgent"),
        signIn(spareKey, "claudeAgent_account_1"),
        signIn(proKey, "codex"),
        plusSignedIn
          ? signIn(plusKey, "codex_account_1")
          : signIn(plusKey, "codex_account_1", "expired", { loginExpiresAt: at(-17 * HOUR) }),
      ],
    },
    {
      environmentId: devboxWork,
      machineScope: workScope,
      accounts: [work],
      pools: [pool(workClaude, [workKey])],
      signIns: [
        signIn(workKey, "claudeAgent", "expiring", {
          loginExpiresAt: at(2 * 24 * HOUR + 6 * HOUR),
        }),
      ],
    },
    {
      environmentId: macBook,
      machineScope: "work",
      accounts: [work],
      pools: [pool(workClaude, [workKey])],
      signIns: [
        signIn(workKey, "claudeAgent", "mismatch", {
          mismatchKind: "otherOrganization",
          observedAccountKey: AccountKey.make("claudeAgent:3333333333333333:org-other"),
        }),
      ],
    },
  ];
}

function reading(
  accountKey: AccountKey,
  usage: { usedPercent: number; pointsPerHour: number; activeSessions: number },
): UsageAccountReading {
  return {
    accountKey,
    providerInstanceIds: [],
    windows: [
      {
        windowId: "five_hour",
        kind: "session",
        label: "5-hour",
        usedPercent: usage.usedPercent,
        resetsAt: at(3 * HOUR),
        windowDurationMins: 300,
        observedAt: at(0),
        stale: false,
        pointsPerHour: usage.pointsPerHour,
        pace: null,
        runsOutAt: null,
        unusedAtResetPercent: null,
      },
    ],
    limitedUntil: null,
    activeSessions: usage.activeSessions,
    lastReadingAt: at(0),
  };
}

// Pro has 12% left and spends 10.5 points an hour, so it reaches 5% left in 40 minutes: 14:45.
// Main has 9% left and spends 6 an hour, so it reaches 5% left in the same 40 minutes.
const readings = [
  reading(mainKey, { usedPercent: 91, pointsPerHour: 6, activeSessions: 1 }),
  reading(spareKey, { usedPercent: 30, pointsPerHour: 0, activeSessions: 0 }),
  reading(proKey, { usedPercent: 88, pointsPerHour: 10.5, activeSessions: 2 }),
  reading(plusKey, { usedPercent: 30, pointsPerHour: 0, activeSessions: 0 }),
];

const machines = (
  load: Partial<Record<EnvironmentId, CanvasMachine["load"]>> = {},
): CanvasMachine[] => [
  {
    environmentId: devboxBiruk,
    label: "devbox · biruk",
    runningThreads: 3,
    load: load[devboxBiruk] ?? { kind: "ready" },
  },
  {
    environmentId: devboxWork,
    label: "devbox · work",
    runningThreads: 1,
    load: load[devboxWork] ?? { kind: "ready" },
  },
  {
    environmentId: macBook,
    label: "MacBook",
    runningThreads: 0,
    load: load[macBook] ?? { kind: "ready" },
  },
];

function Harness({
  workScope = "work",
  plusSignedIn = false,
  load,
}: {
  readonly workScope?: MachineAccountScope;
  readonly plusSignedIn?: boolean;
  readonly load?: Partial<Record<EnvironmentId, CanvasMachine["load"]>>;
}) {
  const fleet = mergeAccountFleet(snapshots(workScope, plusSignedIn));
  const [selection, setSelection] = useState<CanvasFocus | null>(null);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [mode, setMode] = useState<AddAccountMode | null>(null);
  return (
    <div className="flex h-[700px] w-[1100px]">
      <AccountsCanvas
        fleet={fleet}
        groups={poolGroups(fleet)}
        machines={machines(load)}
        manageable={new Set([devboxBiruk, devboxWork, macBook])}
        readings={readings}
        rules={DEFAULT_ACCOUNT_SWITCHING_SETTINGS}
        now={at(0)}
        when={(time) => DateTime.formatIso(time).slice(11, 16)}
        selection={selection}
        onSelect={setSelection}
        rulesOpen={rulesOpen}
        onOpenRules={() => setRulesOpen(true)}
        onCloseRules={() => setRulesOpen(false)}
        onOpenDialog={setMode}
        expanded={expanded}
        onExpandedChange={setExpanded}
        inspector={
          <aside aria-label={rulesOpen ? "Switching rules" : "Overview"}>
            <output aria-label="Selection">{JSON.stringify(selection)}</output>
            <output aria-label="Expanded">{String(expanded)}</output>
            <output aria-label="Dialog">{mode === null ? "" : JSON.stringify(mode)}</output>
          </aside>
        }
      />
    </div>
  );
}

/** A machine node's name is its label, then its subline. */
const machineNode = (label: string) =>
  page.getByRole("button", {
    name: new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} `),
  });
const frame = (poolKey: AccountPoolKey) =>
  document.querySelector<HTMLElement>(`[data-canvas-pool="${poolKey}"]`)!;
const frameAt = (poolKey: AccountPoolKey) => ({
  left: frame(poolKey).style.left,
  top: frame(poolKey).style.top,
});
const accountCard = (accountKey: AccountKey) =>
  document.querySelector<HTMLElement>(`[data-canvas-account="${accountKey}"]`)!;
const handle = (accountKey: AccountKey) =>
  page.elementLocator(document.querySelector<HTMLElement>(`[data-canvas-handle="${accountKey}"]`)!);

async function dragHandle(accountKey: AccountKey, machine: string, during?: () => Promise<void>) {
  await expect.element(machineNode(machine)).toBeVisible();
  await userEvent.hover(page.elementLocator(accountCard(accountKey)));
  await userEvent.hover(handle(accountKey));
  await commands.pointerDown();
  try {
    await userEvent.hover(machineNode(machine));
    await during?.();
  } finally {
    await commands.pointerUp();
  }
}

describe("AccountsCanvas", () => {
  it("draws three machines, three pool frames, their sign-in lines and who takes new threads", async () => {
    await page.viewport(1280, 800);
    await using screen = await render(<Harness />);

    await expect.element(machineNode("devbox · biruk")).toBeVisible();
    await expect.element(machineNode("devbox · work")).toBeVisible();
    await expect.element(machineNode("MacBook")).toBeVisible();
    expect(screen.container.querySelectorAll("[data-canvas-machine]")).toHaveLength(3);
    expect(
      Array.from(screen.container.querySelectorAll("[data-canvas-pool]"), (node) =>
        node.getAttribute("data-canvas-pool"),
      ),
    ).toEqual([personalClaude, personalCodex, workClaude]);

    // Claude pools switch by hand, so only the Codex pool names who takes new threads.
    expect(screen.container.textContent?.match(/New threads/g) ?? []).toEqual(["New threads"]);
    expect(accountCard(proKey).textContent).toContain("New threads");
    expect(accountCard(mainKey).textContent).toContain("9%");
    expect(frame(personalClaude).querySelector("button")!.textContent).toContain("Manual");
    expect(frame(personalCodex).querySelector("button")!.textContent).toContain("Automatic");
    expect(frame(workClaude).querySelector("button")!.textContent).toContain("One account");
    // Plus's sign-in expired, so Pro has nowhere to move.
    expect(screen.container.textContent).not.toContain("% left · about");
    expect(
      Array.from(screen.container.querySelectorAll("[data-canvas-line]"), (line) => [
        line.getAttribute("data-canvas-line"),
        line.getAttribute("data-status"),
      ]).toSorted(),
    ).toEqual(
      [
        [`${mainKey}|${devboxBiruk}|claudeAgent`, "signedIn"],
        [`${spareKey}|${devboxBiruk}|claudeAgent_account_1`, "signedIn"],
        [`${workKey}|${devboxWork}|claudeAgent`, "expiring"],
        [`${workKey}|${macBook}|claudeAgent`, "mismatch"],
        [`${proKey}|${devboxBiruk}|codex`, "signedIn"],
        [`${plusKey}|${devboxBiruk}|codex_account_1`, "expired"],
      ].toSorted(),
    );
    expect(
      Array.from(
        screen.container.querySelectorAll("[data-canvas-line-label]"),
        (label) => label.textContent,
      ).toSorted(),
    ).toEqual(["Different organization", "Expired", "Expires in 2 days"]);
    expect(machineNode("devbox · biruk").element().textContent).toContain("3 agents");
    expect(machineNode("MacBook").element().textContent).toContain("No agents");
  });

  it("tags Spare and Pro for new threads and draws Main's move to Spare when Claude switches automatically", async () => {
    await page.viewport(1280, 800);
    Array.prototype.push.call(AUTOMATIC_SWITCHING_PROVIDERS, "claudeAgent");
    try {
      await using screen = await render(<Harness />);

      const pill = page.getByRole("button", { name: /^Main moves to Spare/ });
      await expect.element(pill).toHaveTextContent("At 5% left · about 14:45");
      expect(screen.container.querySelectorAll("[data-canvas-machine]")).toHaveLength(3);
      expect(screen.container.querySelectorAll("[data-canvas-pool]")).toHaveLength(3);
      expect(screen.container.textContent?.match(/New threads/g) ?? []).toEqual([
        "New threads",
        "New threads",
      ]);
      expect(accountCard(spareKey).textContent).toContain("New threads");
      expect(accountCard(proKey).textContent).toContain("New threads");
      expect(accountCard(mainKey).textContent).not.toContain("New threads");
      expect(frame(personalClaude).querySelector("button")!.textContent).toContain("Automatic");

      await pill.click();

      await expect
        .element(page.getByRole("complementary", { name: "Switching rules" }))
        .toBeVisible();
    } finally {
      Array.prototype.pop.call(AUTOMATIC_SWITCHING_PROVIDERS);
    }
  });

  it("draws Pro's expected move to Plus, and its pill opens Switching rules", async () => {
    await page.viewport(1280, 800);
    await using screen = await render(<Harness plusSignedIn />);

    const pill = page.getByRole("button", { name: /^Pro moves to Plus/ });
    await expect.element(pill).toHaveTextContent("At 5% left · about 14:45");
    expect(screen.container.textContent?.match(/New threads/g) ?? []).toEqual(["New threads"]);
    expect(accountCard(plusKey).textContent).toContain("New threads");

    await pill.click();

    await expect
      .element(page.getByRole("complementary", { name: "Switching rules" }))
      .toBeVisible();
  });

  it("keeps a dragged pool where it was dropped across a re-render, and Reset layout restores it", async () => {
    await page.viewport(1280, 800);
    localStorage.removeItem(CANVAS_POSITIONS_STORAGE_KEY);
    const before = { left: "360px", top: "172px" };
    let moved: { left: string; top: string };
    {
      await using _first = await render(<Harness />);
      await expect.element(machineNode("MacBook")).toBeVisible();
      expect(frameAt(personalCodex)).toEqual(before);

      await userEvent.hover(page.elementLocator(frame(personalCodex).querySelector("button")!));
      await commands.pointerDown();
      try {
        await userEvent.hover(machineNode("MacBook"));
      } finally {
        await commands.pointerUp();
      }
      moved = frameAt(personalCodex);
      expect(moved).not.toEqual(before);
      expect(JSON.parse(localStorage.getItem(CANVAS_POSITIONS_STORAGE_KEY)!)).toEqual({
        [`pool:${personalCodex}`]: [parseFloat(moved.left), parseFloat(moved.top)],
      });
    }

    await using _second = await render(<Harness />);
    await expect.element(machineNode("MacBook")).toBeVisible();
    expect(frameAt(personalCodex)).toEqual(moved);

    await page.getByRole("button", { name: "How to use the canvas" }).click();
    await page.getByRole("button", { name: "Reset layout" }).click();
    await expect.poll(() => frameAt(personalCodex)).toEqual(before);
    expect(JSON.parse(localStorage.getItem(CANVAS_POSITIONS_STORAGE_KEY)!)).toEqual({});
  });

  it("selects on the next click after a drag that ended without one", async () => {
    await page.viewport(1280, 800);
    localStorage.removeItem(CANVAS_POSITIONS_STORAGE_KEY);
    await using _screen = await render(<Harness />);
    await expect.element(machineNode("MacBook")).toBeVisible();
    const canvas = page.getByRole("group", { name: "Canvas of machines and accounts" }).element();

    await userEvent.hover(page.elementLocator(frame(personalCodex).querySelector("button")!));
    await commands.pointerDown();
    try {
      await userEvent.hover(machineNode("MacBook"));
      // A cancelled drag whose release lands off the canvas produces no click.
      canvas.dispatchEvent(new PointerEvent("pointercancel", { pointerId: 1, bubbles: true }));
      canvas.releasePointerCapture(1);
      await commands.resetPointer();
    } finally {
      await commands.pointerUp();
    }
    await expect.element(page.getByLabelText("Selection")).toHaveTextContent("null");

    await machineNode("MacBook").click();
    await expect
      .element(page.getByLabelText("Selection"))
      .toHaveTextContent(JSON.stringify({ kind: "machine", environmentId: macBook }));
  });

  it("moves a focused card 8px per arrow key and 40px with Shift", async () => {
    await page.viewport(1280, 800);
    localStorage.removeItem(CANVAS_POSITIONS_STORAGE_KEY);
    await using _screen = await render(<Harness />);
    await expect.element(machineNode("MacBook")).toBeVisible();
    expect(frameAt(personalClaude)).toEqual({ left: "360px", top: "0px" });

    accountCard(spareKey).focus();
    await userEvent.keyboard("{ArrowDown}");
    expect(frameAt(personalClaude)).toEqual({ left: "360px", top: "8px" });
    await userEvent.keyboard("{Shift>}{ArrowRight}{/Shift}");
    expect(frameAt(personalClaude)).toEqual({ left: "400px", top: "8px" });

    machineNode("MacBook").element().focus();
    const machineBefore = (machineNode("MacBook").element() as HTMLElement).style.top;
    await userEvent.keyboard("{ArrowUp}");
    expect((machineNode("MacBook").element() as HTMLElement).style.top).toBe(
      `${parseFloat(machineBefore) - 8}px`,
    );
  });

  it("explains a refusal on a work machine, then asks again before signing in anyway", async () => {
    await page.viewport(1280, 800);
    await using _screen = await render(<Harness />);

    await dragHandle(mainKey, "MacBook", async () => {
      await expect.element(page.getByText("Work accounts only").first()).toBeVisible();
      expect(machineNode("MacBook").element().textContent).toBe("MacBookWork accounts only");
      expect(machineNode("devbox · work").element().textContent).toBe(
        "devbox · workWork accounts only",
      );
      expect(machineNode("devbox · biruk").element().textContent).toBe(
        "devbox · birukDrop to sign in again",
      );
    });

    await expect
      .element(page.getByText("MacBook is a work machine. Personal accounts aren't offered there."))
      .toBeVisible();
    await expect.element(page.getByLabelText("Dialog")).toHaveTextContent("");
    await page.getByRole("button", { name: "Sign in anyway…" }).click();
    await expect
      .element(
        page.getByText(
          "Its login would sit on a work machine, where work tools can read it. Work threads still never use Main.",
        ),
      )
      .toBeVisible();
    await expect.element(page.getByLabelText("Dialog")).toHaveTextContent("");
    await page.getByRole("button", { name: "Sign in anyway", exact: true }).click();

    expect(JSON.parse(page.getByLabelText("Dialog").element().textContent!)).toEqual({
      kind: "signInElsewhere",
      accountKey: mainKey,
      environmentId: macBook,
      boundaryOverride: true,
    });
  });

  it("closes a refusal without opening the sign-in", async () => {
    await page.viewport(1280, 800);
    await using _screen = await render(<Harness />);

    await dragHandle(mainKey, "MacBook");
    await page.getByRole("button", { name: "Close", exact: true }).click();

    await expect
      .element(page.getByText("MacBook is a work machine. Personal accounts aren't offered there."))
      .not.toBeInTheDocument();
    await expect.element(page.getByLabelText("Dialog")).toHaveTextContent("");
  });

  it("opens the sign-in on a machine that allows the account", async () => {
    await page.viewport(1280, 800);
    await using _screen = await render(<Harness workScope="any" />);

    await dragHandle(mainKey, "devbox · work", async () => {
      await expect.element(page.getByText("Drop to sign in")).toBeVisible();
    });

    expect(JSON.parse(page.getByLabelText("Dialog").element().textContent!)).toEqual({
      kind: "signInElsewhere",
      accountKey: mainKey,
      environmentId: devboxWork,
    });
  });

  it("offers Sign in again where the account's sign-in expired", async () => {
    await page.viewport(1280, 800);
    await using _screen = await render(<Harness />);

    await dragHandle(plusKey, "devbox · biruk");
    await expect.element(page.getByText("Sign in to Plus again on devbox · biruk?")).toBeVisible();
    await page.getByRole("button", { name: "Sign in again" }).click();

    expect(JSON.parse(page.getByLabelText("Dialog").element().textContent!)).toEqual({
      kind: "signInAgain",
      environmentId: devboxBiruk,
      instanceId: "codex_account_1",
      accountKey: plusKey,
    });
  });

  it("steps Escape back from the selection, then out of the full window", async () => {
    await page.viewport(1280, 800);
    await using _screen = await render(<Harness />);
    await page.getByRole("button", { name: "Expand canvas" }).click();
    await expect.element(page.getByLabelText("Expanded")).toHaveTextContent("true");

    await machineNode("devbox · work").click();
    // Hovering a node lights its neighbourhood too, so the pointer leaves before Escape is judged.
    await commands.resetPointer();
    await expect
      .element(page.getByLabelText("Selection"))
      .toHaveTextContent(JSON.stringify({ kind: "machine", environmentId: devboxWork }));
    expect(frame(personalClaude).className).toContain("opacity-40");
    expect(frame(workClaude).className).not.toContain("opacity-40");

    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByLabelText("Selection")).toHaveTextContent("null");
    await expect.element(page.getByLabelText("Expanded")).toHaveTextContent("true");
    expect(frame(personalClaude).className).not.toContain("opacity-40");

    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByLabelText("Expanded")).toHaveTextContent("false");
  });

  it("steps Escape back the same way when focus is not inside the canvas", async () => {
    await page.viewport(1280, 800);
    await using _screen = await render(<Harness />);
    await page.getByRole("button", { name: "Expand canvas" }).click();
    await machineNode("devbox · work").click();
    await commands.resetPointer();
    await expect
      .element(page.getByLabelText("Selection"))
      .toHaveTextContent(JSON.stringify({ kind: "machine", environmentId: devboxWork }));

    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByLabelText("Selection")).toHaveTextContent("null");
    await expect.element(page.getByLabelText("Expanded")).toHaveTextContent("true");

    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByLabelText("Expanded")).toHaveTextContent("false");
  });

  it("shows a machine's snapshot failure on its node", async () => {
    await page.viewport(1280, 800);
    await using _screen = await render(
      <Harness load={{ [macBook]: { kind: "failed", reason: "Connection lost" } }} />,
    );

    await expect.element(page.getByText("Couldn't load accounts")).toBeVisible();
    expect(machineNode("MacBook").element().textContent).toContain("Couldn't load accounts");
    await expect
      .element(page.getByRole("button", { name: "Load accounts on MacBook again" }))
      .toBeVisible();
  });

  it("shows no email address or organization id", async () => {
    await page.viewport(1280, 800);
    await using screen = await render(<Harness />);
    await expect.element(machineNode("MacBook")).toBeVisible();

    const text = screen.container.textContent ?? "";
    const labels = Array.from(screen.container.querySelectorAll("[aria-label]"), (node) =>
      node.getAttribute("aria-label"),
    ).join(" ");
    for (const shown of [text, labels]) {
      expect(shown).not.toContain("@");
      expect(shown).not.toContain(ORGANIZATION_ID);
    }
  });
});
