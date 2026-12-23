import { ThreadId, type ContextMenuItem, type CoordinatorSnapshot } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { PairActionItem } from "./chat/pair/pairView.logic";
import type { CoordinatorFeed } from "./coordinator/coordinatorView.logic";
import {
  buildSidebarThreadMenuItems,
  buildThreadActionMenuItems,
  coordinatorMenuState,
  pairActionOfMenuId,
  threadActionRequiresOperate,
  type ThreadActionMenuState,
} from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  pair: null,
  branch: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  dismissibleQuestionCount: 0,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [
    { id: "hour", label: "In 1 hour", whenLabel: "3:00 PM", snoozedUntil: "2026-08-07T15:00:00Z" },
  ],
};

describe("buildThreadActionMenuItems", () => {
  it.each([false, true])(
    "disables both lifecycle directions without permission (reversed: %s)",
    (reversed) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        isPinned: reversed,
        isSettled: reversed,
        isSnoozed: reversed,
      });
      const expected = reversed
        ? [
            "unpin",
            "unsettle",
            "unsnooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ]
        : [
            "pin",
            "settle",
            "snooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ];
      expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(expected);
      expect(
        items.find((item) => item.id === "snooze")?.children?.every((child) => child.disabled) ??
          true,
      ).toBe(true);
    },
  );

  it("keeps the pop-out action available alongside fork actions", () => {
    const actions = [
      {
        id: "stop",
        disabledReason: null,
      },
    ] satisfies PairActionItem[];
    const state = { ...baseState, pair: { slug: "initiative", actions } };
    const items = buildThreadActionMenuItems({ ...state, canPopout: true });
    expect(items[0]).toMatchObject({ id: "pair-stop", label: "Stop pair" });
    expect(items.find((item) => item.id === "popout")).toMatchObject({
      label: "Pop out into window",
    });
    expect(
      buildThreadActionMenuItems({ ...state, canPopout: true, isPoppedOut: true }).find(
        (item) => item.id === "popout",
      ),
    ).toMatchObject({ label: "Return to main window" });
    expect(buildThreadActionMenuItems(state).find((item) => item.id === "popout")).toBeUndefined();
  });

  it("offers Continue in terminal only for a Claude thread, and needs permission", () => {
    const continueItem = (state: Partial<ThreadActionMenuState>) =>
      buildThreadActionMenuItems({ ...baseState, ...state }).find(
        (item) => item.id === "continue-in-terminal",
      );
    const claude = { label: "Continue in terminal", disabled: false };
    expect(continueItem({ continueInTerminal: claude })).toMatchObject({
      label: "Continue in terminal",
    });
    expect(continueItem({ continueInTerminal: claude })?.disabled).toBeFalsy();
    expect(continueItem({ continueInTerminal: { ...claude, disabled: true } })?.disabled).toBe(
      true,
    );
    expect(continueItem({ continueInTerminal: null })).toBeUndefined();
    expect(continueItem({})).toBeUndefined();
    expect(continueItem({ continueInTerminal: claude, canOperate: false })?.disabled).toBe(true);
  });

  it("offers Recap where a chat view can show it, disabled without a message or operate", () => {
    const recap = (state: Partial<ThreadActionMenuState>) =>
      buildThreadActionMenuItems({ ...baseState, ...state }).find((item) => item.id === "recap");
    expect(recap({})).toBeUndefined();
    expect(recap({ canRecap: true })).toMatchObject({ label: "Recap", icon: "scroll-text" });
    expect(recap({ canRecap: true })?.disabled).toBeFalsy();
    expect(recap({ canRecap: false })?.disabled).toBe(true);
    expect(recap({ canRecap: true, canOperate: false })?.disabled).toBe(true);
    expect(threadActionRequiresOperate("recap")).toBe(true);
  });

  it("disables archive, moving and turning into a project while the thread is running", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      canTurnIntoProject: true,
      canContinueElsewhere: true,
    });
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "turn-into-project")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "continue-elsewhere")?.disabled).toBe(true);
  });
});

describe("send instruction in the thread menu", () => {
  const ids = (state: Partial<ThreadActionMenuState>) =>
    buildThreadActionMenuItems({ ...baseState, ...state }).map((item) => item.id);

  it("offers an enabled Send instruction… to a person who can operate, whatever the thread", () => {
    const items = buildThreadActionMenuItems(baseState);
    expect(items[0]).toMatchObject({ id: "send-instruction", label: "Send instruction…" });
    expect(items[0]?.disabled).toBeFalsy();
    expect(items.filter((item) => item.id === "send-instruction")).toHaveLength(1);
  });

  it("comes right after the pair items, once", () => {
    const actions: ReadonlyArray<PairActionItem> = [
      { id: "check-in", disabledReason: null },
      { id: "stop", disabledReason: null },
    ];
    const order = ids({ pair: { slug: "checkout", actions } });
    expect(order.slice(0, 3)).toEqual(["pair-check-in", "pair-stop", "send-instruction"]);
    expect(order.filter((id) => id === "send-instruction")).toHaveLength(1);
  });

  it("is not offered, not even disabled, without operate permission", () => {
    expect(ids({ canOperate: false })).not.toContain("send-instruction");
    expect(
      ids({
        canOperate: false,
        canTriage: true,
        pair: { slug: "checkout", actions: [{ id: "stop", disabledReason: null }] },
      }),
    ).not.toContain("send-instruction");
  });

  it("needs operate to run", () => {
    expect(threadActionRequiresOperate("send-instruction")).toBe(true);
  });
});

describe("pair items in the thread menu", () => {
  const running: ReadonlyArray<PairActionItem> = [
    { id: "pause-supervision", disabledReason: null },
    { id: "check-in", disabledReason: null },
    { id: "stop", disabledReason: null },
    { id: "settle", disabledReason: "after-it-stops" },
  ];
  const withPair = (
    actions: ReadonlyArray<PairActionItem>,
    state: Partial<ThreadActionMenuState> = {},
  ) => buildThreadActionMenuItems({ ...baseState, ...state, pair: { slug: "checkout", actions } });
  const without = buildThreadActionMenuItems(baseState);
  const ownMenu = without.slice(1);

  it("lists a running pair's actions first, in order, Settle disabled with its reason", () => {
    const items = withPair(running);
    expect(items.slice(0, 4).map((item) => [item.id, item.label])).toEqual([
      ["pair-pause-supervision", "Pause supervision"],
      ["pair-check-in", "Check in now"],
      ["pair-stop", "Stop pair"],
      ["pair-settle", "Settle pair"],
    ]);
    expect(items.slice(0, 3).map((item) => item.disabled)).toEqual([false, false, false]);
    expect(items[3]).toMatchObject({ disabled: true, detail: "After it stops" });
    expect(items.slice(0, 3).some((item) => item.detail !== undefined)).toBe(false);
  });

  it("separates the pair items from the existing menu and leaves that menu otherwise as before", () => {
    const items = withPair(running);
    const [instruction, firstOwn, ...restOwn] = items.slice(4);
    expect(instruction?.id).toBe("send-instruction");
    expect(firstOwn).toEqual({ ...ownMenu[0], separatorBefore: true });
    expect(restOwn).toEqual(ownMenu.slice(1));
    expect(items.slice(0, 4).some((item) => item.separatorBefore === true)).toBe(false);
  });

  it("offers only an enabled Settle for a stopped pair", () => {
    const items = withPair([{ id: "settle", disabledReason: null }]);
    expect(items[0]).toMatchObject({ id: "pair-settle", label: "Settle pair", disabled: false });
    expect(items[0]?.detail).toBeUndefined();
    expect(items).toHaveLength(without.length + 1);
  });

  it("offers Resume in place of Pause, and a Check in that is disabled with no reason text", () => {
    const items = withPair([
      { id: "resume-supervision", disabledReason: null },
      { id: "check-in", disabledReason: "supervision-paused" },
      { id: "stop", disabledReason: null },
      { id: "settle", disabledReason: "after-it-stops" },
    ]);
    expect(items.map((item) => item.id).slice(0, 4)).toEqual([
      "pair-resume-supervision",
      "pair-check-in",
      "pair-stop",
      "pair-settle",
    ]);
    expect(items[0]?.label).toBe("Resume supervision");
    expect(items[1]).toMatchObject({ disabled: true });
    expect(items[1]?.detail).toBeUndefined();
  });

  it("keeps the order it is given", () => {
    const items = withPair([
      { id: "stop", disabledReason: null },
      { id: "check-in", disabledReason: null },
    ]);
    expect(items.slice(0, 2).map((item) => item.id)).toEqual(["pair-stop", "pair-check-in"]);
  });

  it("shows the menu exactly as before without a pair, with no actions, or without operate", () => {
    expect(buildThreadActionMenuItems({ ...baseState, pair: null })).toEqual(without);
    expect(withPair([])).toEqual(without);
    const readOnly = { canOperate: false } as const;
    expect(withPair(running, readOnly)).toEqual(
      buildThreadActionMenuItems({ ...baseState, ...readOnly }),
    );
  });

  it("separates the existing menu from the operator items whether or not a pair leads it", () => {
    expect(ownMenu[0]?.separatorBefore).toBe(true);
    expect(without[0]?.separatorBefore).toBeUndefined();
  });

  it.each([
    ["pair-pause-supervision", "pause-supervision"],
    ["pair-resume-supervision", "resume-supervision"],
    ["pair-check-in", "check-in"],
    ["pair-stop", "stop"],
    ["pair-settle", "settle"],
  ] as const)("%s runs the pair action %s and needs operate", (id, action) => {
    expect(pairActionOfMenuId(id)).toBe(action);
    expect(threadActionRequiresOperate(id)).toBe(true);
  });

  it.each(["settle", "archive", "pair-", "pair-bogus", "pair-toString", "stop"])(
    "%s is not a pair action",
    (id) => {
      expect(pairActionOfMenuId(id)).toBeNull();
    },
  );
});

describe("coordinator items in the thread menu", () => {
  const COORDINATOR_IDS: ReadonlyArray<string> = [
    "coordinate-thread",
    "stop-coordinating",
    "make-coordinator",
    "stop-being-coordinator",
  ];
  const coordinatorIds = (state: Partial<ThreadActionMenuState>) =>
    buildThreadActionMenuItems({ ...baseState, ...state })
      .map((item) => item.id)
      .filter((id) => COORDINATOR_IDS.includes(id));
  const unmarked = { isCoordinated: false, isCoordinator: false, available: true };

  it("offers only Coordinate this on an uncoordinated thread", () => {
    expect(coordinatorIds({ coordinator: unmarked })).toEqual(["coordinate-thread"]);
  });

  it("offers Stop coordinating in place of Coordinate this once the thread is coordinated", () => {
    expect(coordinatorIds({ coordinator: { ...unmarked, isCoordinated: true } })).toEqual([
      "stop-coordinating",
    ]);
  });

  it("offers no coordinator action on its own thread", () => {
    expect(coordinatorIds({ coordinator: { ...unmarked, isCoordinator: true } })).toEqual([]);
  });

  it("leaves out what the server refuses on its own thread, keeping Un-settle", () => {
    const ids = (isSettled: boolean) =>
      buildThreadActionMenuItems({
        ...baseState,
        isSettled,
        canMoveWorkspace: true,
        coordinator: { ...unmarked, isCoordinator: true },
      }).map((item) => item.id);
    for (const refused of ["archive", "delete", "settle", "move-workspace"]) {
      expect(ids(false)).not.toContain(refused);
    }
    expect(ids(true)).toContain("unsettle");
  });

  it("offers no coordinator action when the coordinator is unavailable or unknown", () => {
    expect(coordinatorIds({ coordinator: { ...unmarked, available: false } })).toEqual([]);
    expect(
      coordinatorIds({
        coordinator: { isCoordinated: true, isCoordinator: false, available: false },
      }),
    ).toEqual([]);
    expect(
      coordinatorIds({
        coordinator: { isCoordinated: false, isCoordinator: true, available: false },
      }),
    ).toEqual([]);
    expect(coordinatorIds({ coordinator: null })).toEqual([]);
    expect(coordinatorIds({})).toEqual([]);
  });

  it("labels each action and draws it with the orbit icon", () => {
    const labelled = (coordinator: NonNullable<ThreadActionMenuState["coordinator"]>) =>
      buildThreadActionMenuItems({ ...baseState, coordinator })
        .filter((item) => COORDINATOR_IDS.includes(item.id))
        .map((item) => [item.id, item.label, item.icon]);
    expect(labelled(unmarked)).toEqual([["coordinate-thread", "Coordinate this", "orbit"]]);
    expect(labelled({ ...unmarked, isCoordinated: true })).toEqual([
      ["stop-coordinating", "Stop coordinating", "orbit"],
    ]);
    expect(labelled({ ...unmarked, isCoordinator: true })).toEqual([]);
  });

  it("sits right after Send instruction and leaves the rest of the menu as it was", () => {
    const without = buildThreadActionMenuItems(baseState);
    const items = buildThreadActionMenuItems({ ...baseState, coordinator: unmarked });
    expect(items.slice(0, 2).map((item) => item.id)).toEqual([
      "send-instruction",
      "coordinate-thread",
    ]);
    expect(items.slice(0, 2).map((item) => item.disabled)).toEqual([undefined, undefined]);
    expect(items.filter((item) => !COORDINATOR_IDS.includes(item.id))).toEqual(without);
  });

  it("is not offered, not even disabled, without operate permission", () => {
    expect(coordinatorIds({ canOperate: false, canTriage: true, coordinator: unmarked })).toEqual(
      [],
    );
  });

  it.each(["coordinate-thread", "stop-coordinating"] as const)("%s needs operate to run", (id) => {
    expect(threadActionRequiresOperate(id)).toBe(true);
  });
});

describe("coordinatorMenuState", () => {
  const thread = ThreadId.make("thread-a");
  const other = ThreadId.make("thread-b");
  const record = (threadId: ThreadId, releasedAt: string | null) => ({
    threadId,
    link: { releasedAt },
  });
  const live = (
    coordinatorThreadId: ThreadId | null,
    threads: ReadonlyArray<ReturnType<typeof record>>,
    kind: "live" | "lost" = "live",
  ) =>
    ({
      kind,
      snapshot: { coordinatorThreadId, threads } as unknown as CoordinatorSnapshot,
      receivedAt: new Date("2026-08-07T12:00:00Z"),
    }) satisfies CoordinatorFeed;

  it("marks a thread with an unreleased link as coordinated", () => {
    expect(coordinatorMenuState(live(other, [record(thread, null)]), thread)).toEqual({
      isCoordinated: true,
      isCoordinator: false,
      available: true,
    });
  });

  it("does not mark a thread whose link was released, or one that only another thread has", () => {
    expect(
      coordinatorMenuState(live(other, [record(thread, "2026-08-07T11:00:00Z")]), thread),
    ).toMatchObject({ isCoordinated: false });
    expect(coordinatorMenuState(live(other, [record(other, null)]), thread)).toMatchObject({
      isCoordinated: false,
    });
  });

  it("marks only the thread the snapshot names as the coordinator", () => {
    expect(coordinatorMenuState(live(thread, []), thread)).toEqual({
      isCoordinated: false,
      isCoordinator: true,
      available: true,
    });
    expect(coordinatorMenuState(live(other, []), thread)).toMatchObject({ isCoordinator: false });
    expect(coordinatorMenuState(live(null, []), thread)).toBeNull();
  });

  it("is unavailable until a live snapshot arrives", () => {
    const lost = live(thread, [record(thread, null)], "lost");
    const feeds: ReadonlyArray<CoordinatorFeed> = [
      { kind: "loading" },
      { kind: "unavailable", reason: "not-supported" },
      { kind: "unavailable", reason: "not-configured" },
      { kind: "unavailable", reason: "no-permission" },
      { kind: "failed", detail: "boom", retry: () => {} },
      lost,
    ];
    for (const feed of feeds) expect(coordinatorMenuState(feed, thread)).toBeNull();
  });
});

describe("buildSidebarThreadMenuItems", () => {
  it("keeps guest sharing, copying and triage open to read-only clients", () => {
    const items = buildSidebarThreadMenuItems({
      ...baseState,
      canOperate: false,
      canTriage: true,
      grouped: false,
      branch: "main",
      canShareWithGuest: true,
      canContinueElsewhere: true,
      canMoveWorkspace: true,
      confirmsDelete: true,
    });
    const disabled = (list: ReadonlyArray<ContextMenuItem>): string[] =>
      list.flatMap((item) => [
        ...(item.disabled ? [item.id] : []),
        ...disabled(item.children ?? []),
      ]);
    expect(disabled(items)).toEqual([
      "pin",
      "rename",
      "regenerate-title",
      "organize",
      "group",
      "move-workspace",
      "continue-elsewhere",
      "archive",
      "delete",
    ]);
  });

  it("leads with the operator items and leaves out what the server refuses on a coordinator's thread", () => {
    const sidebarState = {
      ...baseState,
      pair: { slug: "checkout", actions: [{ id: "stop", disabledReason: null }] },
      canContinueElsewhere: true,
      canShareWithGuest: true,
      canMoveWorkspace: true,
      dismissibleQuestionCount: 1,
      confirmsDelete: true,
    } satisfies Parameters<typeof buildSidebarThreadMenuItems>[0];
    const coordinator = { isCoordinated: false, isCoordinator: false, available: true };
    const ids = (list: ReadonlyArray<ContextMenuItem>): string[] =>
      list.flatMap((item) => [item.id, ...ids(item.children ?? [])]);

    const items = buildSidebarThreadMenuItems({ ...sidebarState, coordinator });
    expect(items.slice(0, 4).map((item) => [item.id, item.separatorBefore === true])).toEqual([
      ["pair-stop", false],
      ["send-instruction", false],
      ["coordinate-thread", false],
      ["pin", true],
    ]);
    expect(ids(items)).toContain("dismiss-question");

    const own = ids(
      buildSidebarThreadMenuItems({
        ...sidebarState,
        coordinator: { ...coordinator, isCoordinator: true },
      }),
    );
    for (const refused of ["archive", "delete", "settle", "move-workspace", "continue-elsewhere"]) {
      expect(ids(items)).toContain(refused);
      expect(own).not.toContain(refused);
    }
    expect(own).toContain("share-guest");
  });
});
