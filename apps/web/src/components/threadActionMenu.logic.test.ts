import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { CoordinatorSnapshot } from "@t3tools/contracts/coordinator";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import { describe, expect, it } from "vite-plus/test";

import type { CoordinatorFeed } from "./coordinator/coordinatorView.logic";
import {
  buildSidebarThreadMenuItems,
  buildThreadActionMenuItems,
  coordinatorMenuState,
  isTopLevelThread,
  threadActionRequiresOperate,
  type ThreadActionMenuState,
} from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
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
    const items = buildThreadActionMenuItems({ ...baseState, canPopout: true });
    expect(items.find((item) => item.id === "popout")).toMatchObject({
      label: "Pop out into window",
    });
    expect(
      buildThreadActionMenuItems({ ...baseState, canPopout: true, isPoppedOut: true }).find(
        (item) => item.id === "popout",
      ),
    ).toMatchObject({ label: "Return to main window" });
    expect(
      buildThreadActionMenuItems(baseState).find((item) => item.id === "popout"),
    ).toBeUndefined();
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

  it("is not offered, not even disabled, without operate permission", () => {
    expect(ids({ canOperate: false })).not.toContain("send-instruction");
    expect(ids({ canOperate: false, canTriage: true })).not.toContain("send-instruction");
  });

  it("needs operate to run", () => {
    expect(threadActionRequiresOperate("send-instruction")).toBe(true);
  });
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

  it.each<CoordinatorFeed>([
    { kind: "unavailable", reason: "not-supported" },
    { kind: "unavailable", reason: "not-configured" },
  ])("is null on a server without a coordinator: $reason", (feed) => {
    expect(coordinatorMenuState(feed, thread)).toBeNull();
  });

  it.each<CoordinatorFeed>([
    { kind: "loading" },
    { kind: "unavailable", reason: "no-permission" },
    { kind: "failed", detail: "boom", retry: () => {} },
    live(thread, [record(thread, null)], "lost"),
  ])("is unavailable while the feed cannot say: $kind", (feed) => {
    expect(coordinatorMenuState(feed, thread)).toMatchObject({ available: false });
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
    expect(items.slice(0, 3).map((item) => [item.id, item.separatorBefore === true])).toEqual([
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

describe("Chief menu items", () => {
  const coordinator = { isCoordinated: false, isCoordinator: false, available: true };
  const ordinary = { isChief: false, isOn: true, isTopLevel: true, isClaude: true };
  const chief = { isChief: true, isOn: true, isTopLevel: true, isClaude: true };
  const chiefItems = (state: Partial<ThreadActionMenuState>) =>
    [
      buildThreadActionMenuItems({ ...baseState, ...state }),
      buildSidebarThreadMenuItems({ ...baseState, ...state, confirmsDelete: false }),
    ].map((items) =>
      items
        .filter((item) => item.id.endsWith("-chief"))
        .map(({ label, disabled }) => ({ label, disabled: disabled === true })),
    );
  const make = [{ label: "Make this Chief", disabled: false }];
  const its = [
    { label: "Use another chat", disabled: false },
    { label: "Switch off Chief", disabled: false },
  ];

  it.each<{
    name: string;
    state: Partial<ThreadActionMenuState>;
    offered: ReadonlyArray<{ label: string; disabled: boolean }>;
  }>([
    { name: "an ordinary thread", state: { chief: ordinary }, offered: make },
    { name: "Chief", state: { chief }, offered: its },
    {
      name: "a switched-off Chief",
      state: { chief: { ...chief, isOn: false } },
      offered: its.slice(0, 1),
    },
    {
      name: "Chief that may not be switched off",
      state: { chief: { ...chief, canSwitchOff: false } },
      offered: its.slice(0, 1),
    },
    { name: "no settings permission", state: { chief: null }, offered: [] },
    {
      name: "a child thread",
      state: { chief: { ...ordinary, isTopLevel: false } },
      offered: [],
    },
    {
      name: "a thread of another agent than Claude",
      state: { chief: { ...ordinary, isClaude: false } },
      offered: [],
    },
    {
      name: "a thread of another agent that is already Chief",
      state: { chief: { ...chief, isClaude: false } },
      offered: its,
    },
    {
      name: "the coordinator's thread",
      state: { chief: ordinary, coordinator: { ...coordinator, isCoordinator: true } },
      offered: [],
    },
    {
      name: "an overseen thread",
      state: { chief: ordinary, coordinator: { ...coordinator, isCoordinated: true } },
      offered: [],
    },
    {
      name: "a thread whose coordinator state is unknown",
      state: { chief: ordinary, coordinator: { ...coordinator, available: false } },
      offered: [],
    },
    {
      name: "Chief while the coordinator state is unknown",
      state: { chief, coordinator: { ...coordinator, available: false } },
      offered: its,
    },
    {
      name: "a coordinator's thread already marked Chief",
      state: { chief, coordinator: { ...coordinator, isCoordinator: true } },
      offered: its,
    },
    { name: "a read-only operator", state: { chief: ordinary, canOperate: false }, offered: make },
  ])("on $name", ({ state, offered }) => {
    expect(chiefItems(state)).toEqual([offered, offered]);
  });

  it.each([
    { name: "a root thread", lineage: { parentThreadId: null }, top: true },
    { name: "a fork", lineage: { parentThreadId: "p", relationshipToParent: "fork" }, top: true },
    { name: "a subagent", lineage: { parentThreadId: "p", relationshipToParent: "subagent" } },
    { name: "a side chat", lineage: { parentThreadId: "p", sideChat: true } },
    { name: "an agent-started thread", lineage: { parentThreadId: "p" } },
  ])("$name is top-level: $top", ({ lineage, top }) => {
    expect(
      isTopLevelThread({
        relationshipToParent: null,
        ...lineage,
      } as Parameters<typeof isTopLevelThread>[0]),
    ).toBe(top === true);
  });
});
