import "~/index.css";

import {
  CoordinatorError,
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ThreadId,
  type CoordinatorRuleState,
  type CoordinatorSnapshot,
  type CoordinatorWatch,
  type RuleEffect,
  type RuleId,
  type StandingOrder,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "~/hooks/useSettings";

import { render, type Screen } from "../../../test/render";
import { CoordinatorRulesTab } from "./CoordinatorRulesTab";
import { CoordinatorReadOnlyProvider } from "./coordinatorReadOnly";
import type { CoordinatorFeed } from "./coordinatorView.logic";

const harness = vi.hoisted(() => ({
  feed: { kind: "loading" } as CoordinatorFeed,
  now: new Date(0),
  setEffect: vi.fn(),
  snooze: vi.fn(),
  removeWatch: vi.fn(),
  upsertOrder: vi.fn(),
  retireOrder: vi.fn(),
}));

vi.mock("./useCoordinator", () => ({
  useCoordinatorFeed: () => harness.feed,
  useCoordinatorNow: () => harness.now,
}));
vi.mock("../../rpc/coordinator", () => ({
  setCoordinatorRuleEffect: harness.setEffect,
  snoozeCoordinatorRule: harness.snooze,
  removeCoordinatorWatch: harness.removeWatch,
  upsertCoordinatorStandingOrder: harness.upsertOrder,
  retireCoordinatorStandingOrder: harness.retireOrder,
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => command,
}));

const ENVIRONMENT = EnvironmentId.make("environment-rules");
const at = (hours: number, minutes = 0) => new Date(2026, 11, 14, hours, minutes).toISOString();
const NOW = new Date(2026, 11, 14, 12, 0);
const GENERATED_AT = NOW.toISOString();

const accepted = AsyncResult.success(undefined);
const refused = (detail: string) =>
  AsyncResult.failure(Cause.fail(new CoordinatorError({ reason: "store_failed", detail })));
const lostReply = AsyncResult.failure(Cause.interrupt());

const rule = (id: RuleId, over: Partial<CoordinatorRuleState> = {}): CoordinatorRuleState => ({
  id,
  effect: "now",
  defaultEffect: "now",
  snoozedUntil: null,
  firesToday: [],
  lastFiredAt: null,
  ...over,
});

const watch = (id: string, over: Partial<CoordinatorWatch> = {}): CoordinatorWatch => ({
  id: `watch_${id}` as CoordinatorWatch["id"],
  label: `Watch ${id}`,
  condition: `Condition ${id}`,
  dueAt: at(15),
  threadId: null,
  createdAt: at(8),
  removedAt: null,
  firedAt: null,
  ...over,
});

const order = (id: string, over: Partial<StandingOrder> = {}): StandingOrder => ({
  id: `order_${id}` as StandingOrder["id"],
  text: `Order ${id}`,
  scope: { kind: "all-overseen" },
  createdAt: at(9, 30),
  createdBy: "person",
  retiredAt: null,
  ...over,
});

const CACHE = {
  value: { windowSeconds: 3600, lastModelCallAt: at(11, 30), lapsesAt: at(12, 30) },
  source: "coordinator",
  observedAt: GENERATED_AT,
  budgetSeconds: 60,
} as const;

const snapshot = (over: Partial<CoordinatorSnapshot> = {}): CoordinatorSnapshot => ({
  generatedAt: GENERATED_AT,
  coordinatorThreadId: ThreadId.make("thread-coordinator"),
  sources: [],
  threads: [],
  calls: {
    open: [],
    reviewedToday: [],
    implementationToday: [],
    counts: { waitsForYou: 0, toReview: 0 },
  },
  rules: [],
  cacheWindow: CACHE,
  nextBatchAt: at(14),
  pendingBatch: 3,
  watches: [],
  grant: [],
  standingOrders: [],
  host: { value: null, source: "host", observedAt: GENERATED_AT, budgetSeconds: 60 },
  spend: { value: null, source: "host", observedAt: GENERATED_AT, budgetSeconds: 60 },
  modelMix: { value: null, source: "host", observedAt: GENERATED_AT, budgetSeconds: 60 },
  flags: { open: 0, latest: [] },
  lastWake: null,
  delegate: { value: null, source: "host", observedAt: GENERATED_AT, budgetSeconds: 60 },
  ...over,
});

const feedOf = (
  kind: "live" | "lost",
  over: Partial<CoordinatorSnapshot> = {},
): CoordinatorFeed => ({
  kind,
  snapshot: snapshot(over),
  receivedAt: NOW,
});

const FIRES = [
  { at: at(9, 15), threadId: null, summary: "Build thread stopped" },
  { at: at(10, 40), threadId: null, summary: "Second failure" },
];

const RULES = [
  rule("thread-failed", { firesToday: FIRES }),
  rule("usage-limit-hit", { effect: "batch", defaultEffect: "now" }),
  rule("machine-overloaded", { effect: "panel", defaultEffect: "panel" }),
  rule("deadline-passed", { effect: "batch", defaultEffect: "batch" }),
];

const rowOf = (screen: Screen, id: RuleId) => {
  const row = screen.container.querySelector<HTMLElement>(`[data-rule="${id}"]`);
  if (row === null) throw new Error(`no row for ${id}`);
  return row;
};
const within = (element: HTMLElement) => page.elementLocator(element);
const effectButton = (screen: Screen, id: RuleId, label: string) =>
  within(rowOf(screen, id)).getByRole("button", { name: label, exact: true });
const markers = (row: HTMLElement, marker: string) => row.querySelectorAll(`[${marker}]`);

const arrange = (feed: CoordinatorFeed = feedOf("live", { rules: RULES })) => {
  harness.now = NOW;
  harness.feed = feed;
  harness.setEffect.mockResolvedValue(accepted);
  harness.snooze.mockResolvedValue(accepted);
  harness.removeWatch.mockResolvedValue(accepted);
  harness.upsertOrder.mockResolvedValue(accepted);
  harness.retireOrder.mockResolvedValue(accepted);
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, timestampFormat: "24-hour" });
  return {
    [Symbol.dispose]() {
      vi.resetAllMocks();
      __resetClientSettingsPersistenceForTests();
    },
  };
};

const lostFeed = () =>
  feedOf("lost", {
    rules: RULES,
    watches: [watch("a")],
    standingOrders: [order("a")],
    generatedAt: at(11, 41),
  });

describe("CoordinatorRulesTab", () => {
  const mount = () => render(<CoordinatorRulesTab environmentId={ENVIRONMENT} />);

  describe("drawing the rules", () => {
    it("shows each rule with its translated name, its pressed effect and its fire count", async () => {
      using _arranged = arrange();
      await using screen = await mount();

      await expect.element(page.getByText("Rules", { exact: true })).toBeVisible();
      for (const [id, name, effect, fires] of [
        ["thread-failed", "Thread failed", "Now", "2"],
        ["usage-limit-hit", "Usage limit hit", "Batch", "0"],
        ["machine-overloaded", "Machine overloaded", "Panel", "0"],
      ] as const) {
        const row = rowOf(screen, id);
        expect(row.textContent).toContain(name);
        await expect
          .element(effectButton(screen, id, effect))
          .toHaveAttribute("aria-pressed", "true");
        expect(row.querySelector("[data-fire-count]")?.textContent).toBe(fires);
      }
      await expect
        .element(effectButton(screen, "thread-failed", "Batch"))
        .toHaveAttribute("aria-pressed", "false");
    });

    it("renders as the Rules settings group holding the rules, watches and standing orders", async () => {
      using _arranged = arrange(
        feedOf("live", { rules: RULES, watches: [watch("a")], standingOrders: [order("a")] }),
      );
      await using _screen = await mount();

      const heading = page.getByRole("heading", { level: 2, name: "Rules" });
      await expect.element(heading).toBeVisible();
      const section = heading.element().closest("section");
      expect(section?.id).toBe("coordinator-rules");
      const group = section?.querySelector("[data-slot=settings-group]");
      expect(
        Array.from(
          group?.querySelectorAll<HTMLElement>("[data-rule]") ?? [],
          (row) => row.dataset.rule,
        ),
      ).toEqual(["thread-failed", "usage-limit-hit", "machine-overloaded", "deadline-passed"]);
      expect(group?.querySelector("[data-watch='watch_a']")).not.toBeNull();
      expect(group?.querySelector("[data-order='order_a']")).not.toBeNull();
    });

    it("heads the list with the rule count and the 00 to 24 hour axis", async () => {
      using _arranged = arrange();
      await using screen = await mount();

      expect(screen.container.querySelectorAll("[data-rule]")).toHaveLength(4);
      const heading = page
        .getByRole("heading", { level: 2, name: "Rules" })
        .element().parentElement;
      expect(heading?.textContent).toContain("4");
      const axis = ["00", "06", "12", "18", "24"].map((hour) =>
        page.getByText(hour, { exact: true }),
      );
      for (const hour of axis) await expect.element(hour).toBeVisible();
    });

    it("puts one tick on the strip per fire today, at its hour of the day", async () => {
      using _arranged = arrange();
      await using screen = await mount();

      const ticks = Array.from(markers(rowOf(screen, "thread-failed"), "data-fire"));
      expect(ticks).toHaveLength(2);
      expect(ticks.map((tick) => (tick as HTMLElement).style.left)).toEqual([
        `${((9.25 / 24) * 100).toFixed(3)}%`,
        `${(((10 + 40 / 60) / 24) * 100).toFixed(3)}%`,
      ]);
      expect(markers(rowOf(screen, "machine-overloaded"), "data-fire")).toHaveLength(0);
    });

    it("says when a tick fired and what happened in its tooltip", async () => {
      using _arranged = arrange();
      await using screen = await mount();

      const [first] = Array.from(markers(rowOf(screen, "thread-failed"), "data-fire"));
      await userEvent.hover(within(first as HTMLElement));

      await expect.element(page.getByText("Fired 09:15")).toBeVisible();
      await expect.element(page.getByText("Build thread stopped")).toBeVisible();
    });

    it("names each fire count as a focusable N fires today with the fire times and reasons, and lists the fires in its tooltip", async () => {
      using _arranged = arrange();
      await using screen = await mount();

      const count = (id: RuleId) =>
        rowOf(screen, id).querySelector<HTMLElement>("[data-fire-count]")!;
      expect(count("thread-failed").getAttribute("aria-label")).toBe(
        "2 fires today: Fired 09:15 · Build thread stopped, Fired 10:40 · Second failure",
      );
      expect(count("machine-overloaded").getAttribute("aria-label")).toBe("0 fires today");
      expect(count("thread-failed").tabIndex).toBe(0);

      await userEvent.hover(within(count("thread-failed")));
      await expect.element(page.getByText("Fired 09:15 · Build thread stopped")).toBeVisible();
      await expect.element(page.getByText("Fired 10:40 · Second failure")).toBeVisible();
    });

    it("leaves the fire ticks out of the tab order and the accessibility tree", async () => {
      using _arranged = arrange();
      await using screen = await mount();

      const ticks = Array.from(markers(rowOf(screen, "thread-failed"), "data-fire"));
      expect(ticks).toHaveLength(2);
      for (const tick of ticks) {
        expect(tick.getAttribute("aria-hidden")).toBe("true");
        expect(tick.getAttribute("tabindex")).toBeNull();
      }
    });

    it("gives the cache window and the next batch diamond a focusable plain-text name", async () => {
      using _arranged = arrange();
      await using screen = await mount();

      const row = rowOf(screen, "usage-limit-hit");
      const window = row.querySelector<HTMLElement>("[data-window]")!;
      const diamond = row.querySelector<HTMLElement>("[data-diamond]")!;
      expect(window.getAttribute("aria-label")).toMatch(
        /^(1-hour|5-minute) cache window 11:30–12:30$/,
      );
      expect(diamond.getAttribute("aria-label")).toBe("Next batch 14:00");
      for (const element of [window, diamond]) {
        expect(element.getAttribute("role")).toBe("img");
        expect(element.tabIndex).toBe(0);
      }
    });

    it("draws the now hairline at the current time of day on every strip", async () => {
      using _arranged = arrange();
      await using screen = await mount();

      for (const id of ["thread-failed", "machine-overloaded"] as const) {
        const hairline = rowOf(screen, id).querySelector<HTMLElement>("[data-now]");
        expect(hairline?.style.left).toBe("50%");
      }
    });

    it("mutes a zero fire count and leaves a non-zero one at full strength", async () => {
      using _arranged = arrange();
      await using screen = await mount();

      const zero = rowOf(screen, "machine-overloaded").querySelector("[data-fire-count]");
      const two = rowOf(screen, "thread-failed").querySelector("[data-fire-count]");
      expect(zero?.className).toContain("text-muted-foreground");
      expect(two?.className).not.toContain("text-muted-foreground");
    });

    it("draws the cache window and the next batch diamond on batch rows only", async () => {
      using _arranged = arrange();
      await using screen = await mount();

      for (const id of ["usage-limit-hit", "deadline-passed"] as const) {
        const row = rowOf(screen, id);
        expect(markers(row, "data-window")).toHaveLength(1);
        expect(markers(row, "data-diamond")).toHaveLength(1);
      }
      for (const id of ["thread-failed", "machine-overloaded"] as const) {
        const row = rowOf(screen, id);
        expect(markers(row, "data-window")).toHaveLength(0);
        expect(markers(row, "data-diamond")).toHaveLength(0);
      }
    });

    it("places the window from the last model call to the cache lapse and the diamond at the batch time", async () => {
      using _arranged = arrange();
      await using screen = await mount();

      const row = rowOf(screen, "usage-limit-hit");
      const window = row.querySelector<HTMLElement>("[data-window]");
      const diamond = row.querySelector<HTMLElement>("[data-diamond]");
      expect(window?.style.left).toBe(`${((11.5 / 24) * 100).toFixed(3)}%`);
      expect(window?.style.width).toBe(`${((1 / 24) * 100).toFixed(3)}%`);
      expect(diamond?.style.left).toBe(`${((14 / 24) * 100).toFixed(3)}%`);
    });

    it("draws no diamond on a batch row when no batch is scheduled", async () => {
      using _arranged = arrange();
      harness.feed = feedOf("live", { rules: RULES, nextBatchAt: null });

      await using screen = await mount();

      expect(markers(rowOf(screen, "usage-limit-hit"), "data-diamond")).toHaveLength(0);
      expect(markers(rowOf(screen, "usage-limit-hit"), "data-window")).toHaveLength(1);
    });

    it("leaves a batch row without a window when the cache window has lapsed", async () => {
      using _arranged = arrange();
      harness.feed = feedOf("live", {
        rules: RULES,
        cacheWindow: { ...CACHE, value: { ...CACHE.value, lastModelCallAt: null, lapsesAt: null } },
      });

      await using screen = await mount();

      expect(markers(rowOf(screen, "usage-limit-hit"), "data-window")).toHaveLength(0);
      expect(markers(rowOf(screen, "usage-limit-hit"), "data-diamond")).toHaveLength(1);
    });

    it("shows a dot with the default effect only on a rule that differs from its default", async () => {
      using _arranged = arrange();
      await using screen = await mount();

      expect(markers(rowOf(screen, "usage-limit-hit"), "data-default-dot")).toHaveLength(1);
      for (const id of ["thread-failed", "machine-overloaded", "deadline-passed"] as const) {
        expect(markers(rowOf(screen, id), "data-default-dot")).toHaveLength(0);
      }
      const dot = rowOf(screen, "usage-limit-hit").querySelector<HTMLElement>("[data-default-dot]");
      await userEvent.hover(within(dot as HTMLElement));
      await expect.element(page.getByText("Default: Now", { exact: true }).last()).toBeVisible();
    });

    it("explains each effect in its tooltip", async () => {
      using _arranged = arrange();
      await using screen = await mount();

      const hints: ReadonlyArray<readonly [string, string]> = [
        ["Now", "Wakes the coordinator now"],
        ["Batch", "Batched into the next wake"],
        ["Panel", "Panel only"],
      ];
      for (const [label, hint] of hints) {
        await userEvent.hover(effectButton(screen, "thread-failed", label));
        await expect.element(page.getByText(hint, { exact: true })).toBeVisible();
        await userEvent.unhover(effectButton(screen, "thread-failed", label));
      }
    });

    it("tells the cache window length and the next batch with its pending count in the legend", async () => {
      using _arranged = arrange();
      await using screen = await mount();

      await expect.element(page.getByText("cache 1h")).toBeVisible();
      const diamond = screen.container.querySelector<HTMLElement>("[data-next-batch]");
      expect(diamond?.textContent).toContain("14:00");
      await userEvent.hover(within(diamond as HTMLElement));
      await expect.element(page.getByText("Next batch 14:00 · 3 pending")).toBeVisible();
    });

    it("labels a five minute cache window 5m", async () => {
      using _arranged = arrange();
      harness.feed = feedOf("live", {
        rules: RULES,
        cacheWindow: { ...CACHE, value: { ...CACHE.value, windowSeconds: 300 } },
      });

      await using _screen = await mount();

      await expect.element(page.getByText("cache 5m")).toBeVisible();
      expect(page.getByText("cache 1h").elements()).toHaveLength(0);
    });

    it("reads unknown since its observed time when the cache window has no value", async () => {
      using _arranged = arrange();
      harness.feed = feedOf("live", {
        rules: RULES,
        cacheWindow: { ...CACHE, value: null, observedAt: at(10, 5) },
      });

      await using screen = await mount();

      expect(screen.container.querySelector("[data-cache-swatch]")).toBeNull();
      expect(page.getByText(/cache \d[hm]/).elements()).toHaveLength(0);
      const section = page.getByText("Rules", { exact: true }).element().closest("section");
      expect(section?.querySelector("[data-unknown-since]")?.textContent).toContain("10:05");
    });

    it("says No rules when the list is empty", async () => {
      using _arranged = arrange();
      harness.feed = feedOf("live", { rules: [] });

      await using screen = await mount();

      await expect.element(page.getByText("No rules")).toBeVisible();
      expect(screen.container.querySelectorAll("[data-rule]")).toHaveLength(0);
    });
  });

  describe("changing a rule", () => {
    it("sends the new effect when a different segment is pressed", async () => {
      using _arranged = arrange();
      await using screen = await mount();

      await userEvent.click(effectButton(screen, "thread-failed", "Batch"));

      expect(harness.setEffect).toHaveBeenCalledExactlyOnceWith({
        environmentId: ENVIRONMENT,
        input: { ruleId: "thread-failed", effect: "batch" },
      });
    });

    it("sends each of the three effects for the segment pressed", async () => {
      using _arranged = arrange();
      harness.feed = feedOf("live", { rules: [rule("watch-due", { effect: "batch" })] });
      await using screen = await mount();

      for (const [label, effect] of [
        ["Now", "now"],
        ["Panel", "panel"],
      ] as const satisfies ReadonlyArray<readonly [string, RuleEffect]>) {
        harness.setEffect.mockClear();
        await userEvent.click(effectButton(screen, "watch-due", label));
        expect(harness.setEffect).toHaveBeenCalledExactlyOnceWith({
          environmentId: ENVIRONMENT,
          input: { ruleId: "watch-due", effect },
        });
      }
    });

    it("sends nothing when the pressed segment is the one already active", async () => {
      using _arranged = arrange();
      await using screen = await mount();

      await userEvent.click(effectButton(screen, "thread-failed", "Now"));

      expect(harness.setEffect).not.toHaveBeenCalled();
    });

    it("keeps showing the snapshot effect until the next snapshot carries the new one", async () => {
      using _arranged = arrange();
      await using screen = await mount();

      await userEvent.click(effectButton(screen, "thread-failed", "Panel"));
      await expect
        .element(effectButton(screen, "thread-failed", "Now"))
        .toHaveAttribute("aria-pressed", "true");

      harness.feed = feedOf("live", {
        rules: [rule("thread-failed", { effect: "panel" })],
        generatedAt: at(12, 1),
      });
      await screen.rerender(<CoordinatorRulesTab environmentId={ENVIRONMENT} />);

      await expect
        .element(effectButton(screen, "thread-failed", "Panel"))
        .toHaveAttribute("aria-pressed", "true");
      await expect
        .element(effectButton(screen, "thread-failed", "Now"))
        .toHaveAttribute("aria-pressed", "false");
    });
  });

  describe("snoozing", () => {
    it("snoozes for one hour from now", async () => {
      using _arranged = arrange();
      await using _screen = await mount();

      await userEvent.click(page.getByRole("button", { name: "Snooze 1 h" }).first());

      expect(harness.snooze).toHaveBeenCalledExactlyOnceWith({
        environmentId: ENVIRONMENT,
        input: { ruleId: "thread-failed", until: at(13) },
      });
    });

    it("shows the snooze time on a snoozed row, dims it, and sends null to unsnooze", async () => {
      using _arranged = arrange();
      harness.feed = feedOf("live", {
        rules: [rule("thread-failed", { snoozedUntil: at(13, 5) }), rule("machine-overloaded")],
      });
      await using screen = await mount();

      expect(rowOf(screen, "thread-failed").hasAttribute("data-snoozed")).toBe(true);
      expect(rowOf(screen, "machine-overloaded").hasAttribute("data-snoozed")).toBe(false);
      await userEvent.click(page.getByRole("button", { name: "Snoozed until 13:05 · unsnooze" }));

      expect(harness.snooze).toHaveBeenCalledExactlyOnceWith({
        environmentId: ENVIRONMENT,
        input: { ruleId: "thread-failed", until: null },
      });
    });

    it("treats a snooze that has already ended as not snoozed", async () => {
      using _arranged = arrange();
      harness.feed = feedOf("live", {
        rules: [rule("thread-failed", { snoozedUntil: at(11, 59) })],
      });

      await using screen = await mount();

      expect(rowOf(screen, "thread-failed").hasAttribute("data-snoozed")).toBe(false);
      await expect.element(page.getByRole("button", { name: "Snooze 1 h" })).toBeVisible();
    });

    it("measures the hour from the coordinator clock, not the browser clock", async () => {
      using _arranged = arrange();
      harness.now = new Date(2026, 11, 14, 20, 30);
      await using _screen = await mount();

      await userEvent.click(page.getByRole("button", { name: "Snooze 1 h" }).first());

      expect(harness.snooze).toHaveBeenCalledExactlyOnceWith({
        environmentId: ENVIRONMENT,
        input: { ruleId: "thread-failed", until: at(21, 30) },
      });
    });
  });

  describe("watches", () => {
    it("lists a watch with its label and due time and removes it by id", async () => {
      using _arranged = arrange();
      harness.feed = feedOf("live", { rules: RULES, watches: [watch("a"), watch("b")] });
      await using screen = await mount();

      const row = screen.container.querySelector<HTMLElement>("[data-watch='watch_a']");
      expect(row?.textContent).toContain("Watch a");
      expect(row?.textContent).toContain("by 15:00");
      expect(markers(row as HTMLElement, "data-diamond")).toHaveLength(1);
      await userEvent.click(within(row as HTMLElement).getByRole("button", { name: "Remove" }));

      expect(harness.removeWatch).toHaveBeenCalledExactlyOnceWith({
        environmentId: ENVIRONMENT,
        input: { id: "watch_a" },
      });
    });

    it("counts only the live watches and hides removed and fired ones", async () => {
      using _arranged = arrange();
      harness.feed = feedOf("live", {
        rules: RULES,
        watches: [
          watch("a"),
          watch("gone", { removedAt: at(11) }),
          watch("done", { firedAt: at(11, 30) }),
        ],
      });
      await using screen = await mount();

      expect(screen.container.querySelectorAll("[data-watch]")).toHaveLength(1);
      const heading = page.getByText("Coordinator's watches").element().parentElement;
      expect(heading?.textContent).toContain("1");
      expect(heading?.textContent).toContain("panel only");
    });

    it("keeps the header with a zero count and no rows when there are no watches", async () => {
      using _arranged = arrange();
      await using screen = await mount();

      const heading = page.getByText("Coordinator's watches").element().parentElement;
      expect(heading?.textContent).toBe("Coordinator's watches0panel only");
      expect(screen.container.querySelectorAll("[data-watch]")).toHaveLength(0);
    });

    it("shows the server's refusal on the watch row and keeps the watch listed", async () => {
      using _arranged = arrange();
      harness.removeWatch.mockResolvedValue(refused("The watch is already gone."));
      harness.feed = feedOf("live", { rules: RULES, watches: [watch("a"), watch("b")] });
      await using screen = await mount();

      const row = screen.container.querySelector<HTMLElement>("[data-watch='watch_a']");
      await userEvent.click(within(row as HTMLElement).getByRole("button", { name: "Remove" }));

      await expect
        .element(within(row as HTMLElement).getByRole("alert"))
        .toHaveTextContent("The watch is already gone.");
      const other = screen.container.querySelector<HTMLElement>("[data-watch='watch_b']");
      expect(other?.querySelector("[role=alert]")).toBeNull();
    });
  });

  describe("standing orders", () => {
    it("lists an order with its text, scope, who set it and when, and retires it by id", async () => {
      using _arranged = arrange();
      harness.feed = feedOf("live", { rules: RULES, standingOrders: [order("a")] });
      await using screen = await mount();

      const row = screen.container.querySelector<HTMLElement>("[data-order='order_a']");
      expect(row?.textContent).toContain("Order a");
      expect(row?.textContent).toContain("all coordinated threads");
      expect(row?.textContent).toContain("Set by you 09:30");
      await userEvent.click(within(row as HTMLElement).getByRole("button", { name: "Retire" }));

      expect(harness.retireOrder).toHaveBeenCalledExactlyOnceWith({
        environmentId: ENVIRONMENT,
        input: { id: "order_a" },
      });
    });

    it("shows an order the coordinator set as set by the coordinator", async () => {
      using _arranged = arrange();
      harness.feed = feedOf("live", {
        rules: RULES,
        standingOrders: [order("a", { createdBy: "coordinator" })],
      });

      await using _screen = await mount();

      await expect.element(page.getByText("Set by the coordinator 09:30")).toBeVisible();
    });

    it("shows an order the coordinator recorded for the person as recorded, not set by them", async () => {
      using _arranged = arrange();
      harness.feed = feedOf("live", {
        rules: RULES,
        standingOrders: [order("a", { createdBy: "coordinator", forPerson: true })],
      });

      await using _screen = await mount();

      await expect
        .element(page.getByText("Recorded for you by the coordinator 09:30"))
        .toBeVisible();
      expect(page.getByText("Set by you 09:30").query()).toBeNull();
    });

    it("names the thread count for a scoped order, singular for one", async () => {
      using _arranged = arrange();
      harness.feed = feedOf("live", {
        rules: RULES,
        standingOrders: [
          order("one", { scope: { kind: "threads", threadIds: [ThreadId.make("t1")] } }),
          order("two", {
            scope: { kind: "threads", threadIds: [ThreadId.make("t1"), ThreadId.make("t2")] },
          }),
        ],
      });

      await using screen = await mount();

      const text = (id: string) =>
        screen.container.querySelector(`[data-order='order_${id}']`)?.textContent ?? "";
      expect(text("one")).toContain("1 thread");
      expect(text("one")).not.toContain("1 threads");
      expect(text("two")).toContain("2 threads");
    });

    it("hides retired orders and counts only the active ones", async () => {
      using _arranged = arrange();
      harness.feed = feedOf("live", {
        rules: RULES,
        standingOrders: [order("a"), order("old", { retiredAt: at(10) })],
      });
      await using screen = await mount();

      expect(screen.container.querySelectorAll("[data-order]")).toHaveLength(1);
      const heading = page.getByText("Standing orders").element().parentElement;
      expect(heading?.textContent).toBe("Standing orders1");
    });

    it("keeps the header with a zero count and no rows when there are no orders", async () => {
      using _arranged = arrange();
      await using screen = await mount();

      const heading = page.getByText("Standing orders").element().parentElement;
      expect(heading?.textContent).toBe("Standing orders0");
      expect(screen.container.querySelectorAll("[data-order]")).toHaveLength(0);
    });

    it("adds an order for all coordinated threads with the typed text and clears the field", async () => {
      using _arranged = arrange();
      await using _screen = await mount();

      const input = page.getByRole("textbox", { name: "Add order" });
      await userEvent.fill(input, "  Never touch the release branch  ");
      await userEvent.click(page.getByRole("button", { name: "Add order" }));

      expect(harness.upsertOrder).toHaveBeenCalledExactlyOnceWith({
        environmentId: ENVIRONMENT,
        input: { text: "Never touch the release branch", scope: { kind: "all-overseen" } },
      });
      await expect.element(input).toHaveValue("");
    });

    it("sends nothing for an empty or whitespace-only order", async () => {
      using _arranged = arrange();
      await using _screen = await mount();

      const add = page.getByRole("button", { name: "Add order" });
      await expect.element(add).toBeDisabled();
      await userEvent.fill(page.getByRole("textbox", { name: "Add order" }), "   ");
      await expect.element(add).toBeDisabled();
      await userEvent.type(page.getByRole("textbox", { name: "Add order" }), "{Enter}");

      expect(harness.upsertOrder).not.toHaveBeenCalled();
    });

    it("keeps the typed text and shows the refusal when adding fails", async () => {
      using _arranged = arrange();
      harness.upsertOrder.mockResolvedValue(refused("Too many standing orders."));
      await using _screen = await mount();

      const input = page.getByRole("textbox", { name: "Add order" });
      await userEvent.fill(input, "Keep it quiet");
      await userEvent.click(page.getByRole("button", { name: "Add order" }));

      await expect.element(page.getByRole("alert")).toHaveTextContent("Too many standing orders.");
      await expect.element(input).toHaveValue("Keep it quiet");
    });
  });

  describe("when a command fails", () => {
    it("shows the server detail on that row only and leaves the control on the snapshot value", async () => {
      using _arranged = arrange();
      harness.setEffect.mockResolvedValue(refused("Rule is locked by policy."));
      await using screen = await mount();

      await userEvent.click(effectButton(screen, "thread-failed", "Panel"));

      const alert = within(rowOf(screen, "thread-failed")).getByRole("alert");
      await expect.element(alert).toHaveTextContent("Rule is locked by policy.");
      expect(rowOf(screen, "machine-overloaded").querySelector("[role=alert]")).toBeNull();
      await expect
        .element(effectButton(screen, "thread-failed", "Now"))
        .toHaveAttribute("aria-pressed", "true");
      await expect.element(effectButton(screen, "thread-failed", "Now")).toBeEnabled();
    });

    it("shows the server detail when a snooze is refused", async () => {
      using _arranged = arrange();
      harness.snooze.mockResolvedValue(refused("Snooze limit reached."));
      await using screen = await mount();

      await userEvent.click(
        within(rowOf(screen, "thread-failed")).getByRole("button", { name: "Snooze 1 h" }),
      );

      await expect
        .element(within(rowOf(screen, "thread-failed")).getByRole("alert"))
        .toHaveTextContent("Snooze limit reached.");
      expect(rowOf(screen, "thread-failed").hasAttribute("data-snoozed")).toBe(false);
    });

    it("falls back to a plain sentence when the failure carries no detail", async () => {
      using _arranged = arrange();
      harness.setEffect.mockResolvedValue(AsyncResult.failure(Cause.fail({ unexpected: true })));
      await using screen = await mount();

      await userEvent.click(effectButton(screen, "thread-failed", "Panel"));

      await expect
        .element(within(rowOf(screen, "thread-failed")).getByRole("alert"))
        .toHaveTextContent("The coordinator did not accept the change.");
    });

    it("clears the refusal once the same row succeeds", async () => {
      using _arranged = arrange();
      harness.setEffect.mockResolvedValueOnce(refused("Rule is locked by policy."));
      await using screen = await mount();

      await userEvent.click(effectButton(screen, "thread-failed", "Panel"));
      await expect.element(within(rowOf(screen, "thread-failed")).getByRole("alert")).toBeVisible();
      await userEvent.click(effectButton(screen, "thread-failed", "Panel"));

      expect(harness.setEffect).toHaveBeenCalledTimes(2);
      expect(rowOf(screen, "thread-failed").querySelector("[role=alert]")).toBeNull();
    });
  });

  describe("when a command's reply never arrives", () => {
    it("says Not confirmed with a Retry and holds the control", async () => {
      using _arranged = arrange();
      harness.setEffect.mockResolvedValue(lostReply);
      await using screen = await mount();

      await userEvent.click(effectButton(screen, "thread-failed", "Panel"));

      const alert = within(rowOf(screen, "thread-failed")).getByRole("alert");
      await expect.element(alert.getByText("Not confirmed")).toBeVisible();
      await expect.element(alert.getByRole("button", { name: "Retry" })).toBeVisible();
      await expect.element(effectButton(screen, "thread-failed", "Batch")).toBeDisabled();
      await expect
        .element(within(rowOf(screen, "thread-failed")).getByRole("button", { name: "Snooze 1 h" }))
        .toBeDisabled();
    });

    it("sends the same change again on Retry", async () => {
      using _arranged = arrange();
      harness.setEffect.mockResolvedValueOnce(lostReply);
      await using screen = await mount();

      await userEvent.click(effectButton(screen, "thread-failed", "Panel"));
      await userEvent.click(
        within(rowOf(screen, "thread-failed")).getByRole("button", { name: "Retry" }),
      );

      expect(harness.setEffect).toHaveBeenCalledTimes(2);
      expect(harness.setEffect).toHaveBeenLastCalledWith({
        environmentId: ENVIRONMENT,
        input: { ruleId: "thread-failed", effect: "panel" },
      });
      expect(rowOf(screen, "thread-failed").querySelector("[role=alert]")).toBeNull();
    });

    it("stays unconfirmed when the retry's reply is lost too", async () => {
      using _arranged = arrange();
      harness.setEffect.mockResolvedValue(lostReply);
      await using screen = await mount();

      await userEvent.click(effectButton(screen, "thread-failed", "Panel"));
      await userEvent.click(
        within(rowOf(screen, "thread-failed")).getByRole("button", { name: "Retry" }),
      );

      await expect
        .element(
          within(rowOf(screen, "thread-failed")).getByRole("alert").getByText("Not confirmed"),
        )
        .toBeVisible();
      expect(harness.setEffect).toHaveBeenCalledTimes(2);
    });

    it("settles from the next snapshot and re-enables the control", async () => {
      using _arranged = arrange();
      harness.setEffect.mockResolvedValue(lostReply);
      await using screen = await mount();

      await userEvent.click(effectButton(screen, "thread-failed", "Panel"));
      await expect.element(within(rowOf(screen, "thread-failed")).getByRole("alert")).toBeVisible();

      harness.feed = feedOf("live", {
        rules: [rule("thread-failed", { effect: "panel" })],
        generatedAt: at(12, 2),
      });
      await screen.rerender(<CoordinatorRulesTab environmentId={ENVIRONMENT} />);

      expect(rowOf(screen, "thread-failed").querySelector("[role=alert]")).toBeNull();
      await expect
        .element(effectButton(screen, "thread-failed", "Panel"))
        .toHaveAttribute("aria-pressed", "true");
      await expect.element(effectButton(screen, "thread-failed", "Now")).toBeEnabled();
    });

    it("holds only the row that was not confirmed", async () => {
      using _arranged = arrange();
      harness.setEffect.mockResolvedValue(lostReply);
      await using screen = await mount();

      await userEvent.click(effectButton(screen, "thread-failed", "Panel"));

      await expect.element(effectButton(screen, "thread-failed", "Panel")).toBeDisabled();
      await expect.element(effectButton(screen, "machine-overloaded", "Now")).toBeEnabled();
    });
  });

  describe("while loading", () => {
    it("shows five skeleton rows and no rules, then settles to the rules", async () => {
      using _arranged = arrange();
      harness.feed = { kind: "loading" };
      await using screen = await mount();

      expect(screen.container.querySelectorAll("[data-skeleton-row]")).toHaveLength(5);
      expect(screen.container.querySelectorAll("[data-rule]")).toHaveLength(0);

      harness.feed = feedOf("live", { rules: RULES });
      await screen.rerender(<CoordinatorRulesTab environmentId={ENVIRONMENT} />);

      expect(screen.container.querySelectorAll("[data-skeleton-row]")).toHaveLength(0);
      expect(screen.container.querySelectorAll("[data-rule]")).toHaveLength(4);
    });
  });

  describe("when the feed has no snapshot", () => {
    it("reports a failed feed with its detail and a retry that calls the feed's retry", async () => {
      using _arranged = arrange();
      const retry = vi.fn();
      harness.feed = { kind: "failed", detail: "disk is full", retry };
      await using _screen = await mount();

      await expect.element(page.getByRole("alert").getByText("disk is full")).toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "Retry" }));

      expect(retry).toHaveBeenCalledOnce();
    });

    it("says the server has no coordinator when it does not support one", async () => {
      using _arranged = arrange();
      harness.feed = { kind: "unavailable", reason: "not-supported" };
      await using screen = await mount();

      await expect.element(page.getByText("This server has no coordinator.")).toBeVisible();
      expect(screen.container.querySelectorAll("[data-rule]")).toHaveLength(0);
    });
  });

  describe("while the feed is lost", () => {
    it("disables every control and presses no effect", async () => {
      using _arranged = arrange(lostFeed());
      await using screen = await mount();

      for (const id of ["thread-failed", "usage-limit-hit", "machine-overloaded"] as const) {
        for (const label of ["Now", "Batch", "Panel"]) {
          const button = effectButton(screen, id, label);
          await expect.element(button).toBeDisabled();
          await expect.element(button).toHaveAttribute("aria-pressed", "false");
        }
        await expect
          .element(within(rowOf(screen, id)).getByRole("button", { name: "Snooze 1 h" }))
          .toBeDisabled();
      }
      const watchRow = screen.container.querySelector<HTMLElement>("[data-watch]");
      await expect
        .element(within(watchRow as HTMLElement).getByRole("button", { name: "Remove" }))
        .toBeDisabled();
      const orderRow = screen.container.querySelector<HTMLElement>("[data-order]");
      await expect
        .element(within(orderRow as HTMLElement).getByRole("button", { name: "Retire" }))
        .toBeDisabled();
      await expect.element(page.getByRole("textbox", { name: "Add order" })).toBeDisabled();
      await expect.element(page.getByRole("button", { name: "Add order" })).toBeDisabled();
    });

    it("sends nothing when a disabled control is pressed", async () => {
      using _arranged = arrange(lostFeed());
      await using screen = await mount();

      await userEvent.click(effectButton(screen, "thread-failed", "Panel"), { force: true });

      expect(harness.setEffect).not.toHaveBeenCalled();
      expect(harness.snooze).not.toHaveBeenCalled();
    });

    it("says Reconnecting on a disabled control's tooltip", async () => {
      using _arranged = arrange(lostFeed());
      await using screen = await mount();

      const gate = rowOf(screen, "thread-failed").querySelector<HTMLElement>("[tabindex='0']");
      await userEvent.hover(within(gate as HTMLElement));

      await expect.element(page.getByText("Reconnecting")).toBeVisible();
    });

    it("shows each strip as unknown since the snapshot time instead of the last ticks and counts", async () => {
      using _arranged = arrange(lostFeed());
      await using screen = await mount();

      for (const id of ["thread-failed", "machine-overloaded"] as const) {
        const row = rowOf(screen, id);
        expect(row.querySelector("[data-unknown-since]")?.textContent).toContain("11:41");
        expect(markers(row, "data-fire")).toHaveLength(0);
        expect(markers(row, "data-now")).toHaveLength(0);
        expect(row.querySelector("[data-fire-count]")).toBeNull();
      }
    });

    it("reads the cache window as unknown and drops the next batch from the legend", async () => {
      using _arranged = arrange(lostFeed());
      await using screen = await mount();

      expect(screen.container.querySelector("[data-cache-swatch]")).toBeNull();
      expect(screen.container.querySelector("[data-next-batch]")).toBeNull();
      expect(page.getByText("cache 1h").elements()).toHaveLength(0);
    });

    it("does not draw a watch's due time as a known value", async () => {
      using _arranged = arrange(lostFeed());
      await using screen = await mount();

      const row = screen.container.querySelector<HTMLElement>("[data-watch]");
      expect(row?.textContent).not.toContain("by 15:00");
      expect(markers(row as HTMLElement, "data-diamond")).toHaveLength(0);
    });
  });

  describe("read-only access", () => {
    it("disables the effect toggle, snooze, remove, retire and add order, and says why", async () => {
      using _arranged = arrange();
      harness.feed = feedOf("live", {
        rules: RULES,
        watches: [watch("a")],
        standingOrders: [order("a")],
      });
      await using screen = await render(
        <CoordinatorReadOnlyProvider value>
          <CoordinatorRulesTab environmentId={ENVIRONMENT} />
        </CoordinatorReadOnlyProvider>,
      );

      for (const label of ["Now", "Batch", "Panel"]) {
        await expect.element(effectButton(screen, "thread-failed", label)).toBeDisabled();
      }
      for (const snooze of page.getByRole("button", { name: "Snooze 1 h" }).all()) {
        await expect.element(snooze).toBeDisabled();
      }
      await expect.element(page.getByRole("button", { name: "Remove" })).toBeDisabled();
      await expect.element(page.getByRole("button", { name: "Retire" })).toBeDisabled();
      await expect.element(page.getByRole("textbox", { name: "Add order" })).toBeDisabled();
      await expect.element(page.getByRole("button", { name: "Add order" })).toBeDisabled();

      await userEvent.hover(screen.container.querySelector("[data-order] span[tabindex]")!);
      await expect.element(page.getByText("Read-only access")).toBeVisible();
    });
  });
});
