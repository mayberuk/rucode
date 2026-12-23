import { mFallback } from "gt-react";
import { describe, expect, it } from "vite-plus/test";

import {
  isDefaultThreadDetailsVisibility,
  listedThreadDetailsItems,
  moveThreadDetailsBlock,
  resolveThreadDetailsOrder,
  resolveThreadDetailsVisibility,
  RESET_THREAD_DETAILS_ITEMS,
  setThreadDetailsItem,
  THREAD_DETAILS_BLOCKS,
  THREAD_DETAILS_ITEMS,
} from "./threadDetailsItems";

const usage = THREAD_DETAILS_ITEMS.find((item) => item.id === "usage")!;
const machineLoad = THREAD_DETAILS_ITEMS.find((item) => item.id === "machineLoad")!;
const noChoices = { threadDetailsItems: {}, threadDetailsUsageEnabled: false };

describe("thread details items", () => {
  it.each([
    {
      legacy: true,
      items: { usage: false },
      usage: false,
      context: true,
<<<<<<< HEAD
      usageMeter: true,
      gitActions: true,
      repositories: false,
=======
      repositories: true,
>>>>>>> refs/upstream-sync/pin
    },
    {
      legacy: false,
      items: { usage: true, retired: false, gitActions: false },
      usage: true,
      context: false,
<<<<<<< HEAD
      usageMeter: true,
      gitActions: false,
      repositories: false,
    },
    {
      legacy: false,
      items: { usageMeter: false },
      usage: false,
      context: false,
      usageMeter: false,
      gitActions: true,
      repositories: true,
    },
    {
      legacy: true,
      items: { usageMeter: false },
      usage: true,
      context: true,
      usageMeter: false,
      gitActions: true,
      repositories: true,
    },
    {
      legacy: false,
      items: { usageMeter: true },
      usage: false,
      context: false,
      usageMeter: true,
      gitActions: true,
      repositories: true,
=======
      repositories: false,
>>>>>>> refs/upstream-sync/pin
    },
  ])("resolves Usage and Context from overrides and the retired Labs flag: %o", (row) => {
    const visibility = resolveThreadDetailsVisibility({
      threadDetailsItems: row.items,
      threadDetailsUsageEnabled: row.legacy,
    });
    expect(visibility.usage).toBe(row.usage);
    expect(visibility.context).toBe(row.context);
    expect(visibility).toMatchObject({ usageMeter: row.usageMeter });
    expect(visibility.servers).toBe(true);
<<<<<<< HEAD
    expect(visibility.initiative).toBe(true);
    expect(visibility.gitActions).toBe(row.gitActions);
=======
    expect(visibility.gitActions).toBe(false);
    expect(visibility.branch).toBe(true);
    expect(visibility.changes).toBe(true);
>>>>>>> refs/upstream-sync/pin
    expect(visibility.repositories).toBe(row.repositories);
  });

  it.each([{}, { gitActions: false }, { gitActions: true, repositories: false }])(
    "keeps Repositories where it was when Git actions changes: %o",
    (items) => {
      const settings = { threadDetailsItems: items, threadDetailsUsageEnabled: false };
      const before = resolveThreadDetailsVisibility(settings);
      const gitActions = THREAD_DETAILS_ITEMS.find((item) => item.id === "gitActions")!;
      const after = resolveThreadDetailsVisibility({
        ...settings,
        threadDetailsItems: setThreadDetailsItem(settings, gitActions, !before.gitActions),
      });
      expect(after.gitActions).toBe(!before.gitActions);
      expect(after.repositories).toBe(before.repositories);
    },
  );

  it("keeps the usage meter beside Usage and stores its visibility override", () => {
    const hidden = { threadDetailsItems: { servers: false }, threadDetailsUsageEnabled: false };

    const meter = THREAD_DETAILS_ITEMS.find((item) => item.id === "usageMeter")!;
    expect(mFallback(meter.label)).toBe("Usage meter");
    expect(meter.defaultVisible).toBe(true);
    expect(THREAD_DETAILS_ITEMS[THREAD_DETAILS_ITEMS.indexOf(usage) + 1]).toBe(meter);
    const meterHidden = { ...hidden, threadDetailsItems: { servers: false, usageMeter: false } };
    expect(setThreadDetailsItem(hidden, meter, false)).toEqual(meterHidden.threadDetailsItems);
    expect(setThreadDetailsItem(meterHidden, meter, true)).toEqual({ servers: false });
    expect(
      isDefaultThreadDetailsVisibility(
        resolveThreadDetailsVisibility({
          ...RESET_THREAD_DETAILS_ITEMS,
          threadDetailsItems: { usageMeter: false },
        }),
      ),
    ).toBe(false);
    const reset = resolveThreadDetailsVisibility(RESET_THREAD_DETAILS_ITEMS);
    expect(reset).toMatchObject({ usageMeter: true, usage: false, context: false });
    expect(isDefaultThreadDetailsVisibility(reset)).toBe(true);
  });

  describe("Machine load", () => {
    const defaultVisibility = {
      coordinator: true,
      environment: true,
      openIn: true,
      scripts: true,
      branch: true,
      gitActions: true,
      repositories: true,
      changes: true,
      servers: true,
      automations: true,
      lineage: true,
      sideChats: true,
      initiative: true,
      tasks: false,
      usage: false,
      usageMeter: true,
      context: false,
      machineLoad: true,
    };
    const off = { ...noChoices, threadDetailsItems: { machineLoad: false } };

    it("shows Machine load by default and keeps the other defaults", () => {
      expect(resolveThreadDetailsVisibility(noChoices)).toEqual(defaultVisibility);
    });

    it("keeps Machine load hidden when the saved choice is off", () => {
      expect(resolveThreadDetailsVisibility(off).machineLoad).toBe(false);
    });

    it("shows Machine load when the saved choice is on", () => {
      const on = { ...noChoices, threadDetailsItems: { machineLoad: true } };
      expect(resolveThreadDetailsVisibility(on).machineLoad).toBe(true);
    });

    it("stores false when Machine load is turned off", () => {
      expect(setThreadDetailsItem(noChoices, machineLoad, false)).toEqual({
        machineLoad: false,
      });
    });

    it("clears the saved choice when Machine load is turned back on", () => {
      expect(setThreadDetailsItem(off, machineLoad, true)).toEqual({});
    });

    it("counts the reset state with Machine load on as default", () => {
      expect(resolveThreadDetailsVisibility(RESET_THREAD_DETAILS_ITEMS)).toEqual(defaultVisibility);
      expect(isDefaultThreadDetailsVisibility(defaultVisibility)).toBe(true);
    });

    it("counts Machine load off as a change from the default", () => {
      expect(isDefaultThreadDetailsVisibility({ ...defaultVisibility, machineLoad: false })).toBe(
        false,
      );
    });
  });

  it("keeps unrelated choices when turning Machine load off again", () => {
    const settings = { ...noChoices, threadDetailsItems: { machineLoad: false, servers: false } };
    expect(setThreadDetailsItem(settings, machineLoad, false)).toEqual({
      machineLoad: false,
      servers: false,
    });
  });

  it("keeps unrelated choices when turning Machine load on again", () => {
    const settings = { ...noChoices, threadDetailsItems: { servers: false } };
    expect(setThreadDetailsItem(settings, machineLoad, true)).toEqual({ servers: false });
  });

  it("orders blocks from the saved list, keeping unknown ids out and missing ones near their default neighbor", () => {
    expect(
      resolveThreadDetailsOrder({
        threadDetailsOrder: ["relationships", "retired", "environment", "branch", "relationships"],
      }),
    ).toEqual([
      "coordinator",
      "relationships",
      "initiative",
      "tasks",
      "usage",
      "usageMeter",
      "context",
      "machineLoad",
      "environment",
      "workspace",
      "openIn",
      "scripts",
      "branch",
      "git",
      "repositories",
      "servers",
      "automations",
    ]);
  });

  it("saves an order equal to the default as empty", () => {
    const order = resolveThreadDetailsOrder({ threadDetailsOrder: [] });
    expect(order).toEqual([
      "coordinator",
      "environment",
      "openIn",
      "scripts",
      "branch",
      "git",
      "repositories",
      "servers",
      "automations",
      "relationships",
      "initiative",
      "tasks",
      "usage",
      "usageMeter",
      "context",
      "machineLoad",
    ]);
    const moved = moveThreadDetailsBlock(order, "usage", "usageMeter");
    expect(moved.slice(moved.indexOf("usageMeter"), moved.indexOf("context"))).toEqual([
      "usageMeter",
      "usage",
    ]);
    expect(
      moveThreadDetailsBlock(
        resolveThreadDetailsOrder({ threadDetailsOrder: moved }),
        "usage",
        "usageMeter",
      ),
    ).toEqual([]);
<<<<<<< HEAD
    expect(moveThreadDetailsBlock(order, "environment", "openIn").slice(0, 4)).toEqual([
      "coordinator",
      "openIn",
=======
    expect(moveThreadDetailsBlock(order, "environment", "workspace").slice(0, 2)).toEqual([
      "workspace",
>>>>>>> refs/upstream-sync/pin
      "environment",
      "scripts",
    ]);
  });

  describe("Coordinator", () => {
    const coordinator = THREAD_DETAILS_ITEMS.find((item) => item.id === "coordinator")!;
    const hidden = { ...noChoices, threadDetailsItems: { coordinator: false } };

    it("is an item that is on by default and a block outside any group, shown first", () => {
      expect(mFallback(coordinator.label)).toBe("Coordinator");
      expect(coordinator.defaultVisible).toBe(true);
      expect(THREAD_DETAILS_ITEMS[0]).toBe(coordinator);
      expect(THREAD_DETAILS_BLOCKS[0]).toMatchObject({ id: "coordinator", group: null });
    });

    it("resolves every item, the coordinator one included, when no context is given", () => {
      expect(resolveThreadDetailsVisibility(noChoices).coordinator).toBe(true);
      expect(resolveThreadDetailsVisibility(hidden).coordinator).toBe(false);
      expect(listedThreadDetailsItems().map((item) => item.id)).toEqual(
        THREAD_DETAILS_ITEMS.map((item) => item.id),
      );
    });

    it("shows only the desk even if the saved coordinator choice is off", () => {
      const context = { isCoordinatorThread: true };
      expect(resolveThreadDetailsVisibility(noChoices, context).coordinator).toBe(true);
      expect(
        Object.entries(resolveThreadDetailsVisibility(hidden, context)).filter(
          ([, visible]) => visible,
        ),
      ).toEqual([["coordinator", true]]);
      expect(listedThreadDetailsItems(context)).toEqual([coordinator]);
    });

    it("hides it, and leaves it out of the list, on any other thread", () => {
      const context = { isCoordinatorThread: false };
      const visibility = resolveThreadDetailsVisibility(noChoices, context);
      expect(visibility.coordinator).toBe(false);
      expect(visibility.environment).toBe(true);
      expect(listedThreadDetailsItems(context).map((item) => item.id)).not.toContain("coordinator");
      expect(listedThreadDetailsItems(context)).toHaveLength(THREAD_DETAILS_ITEMS.length - 1);
    });

    it("does not count the hidden coordinator item as a change from the default", () => {
      const context = { isCoordinatorThread: false };
      const visibility = resolveThreadDetailsVisibility(noChoices, context);
      expect(isDefaultThreadDetailsVisibility(visibility, context)).toBe(true);
      expect(isDefaultThreadDetailsVisibility(visibility)).toBe(false);
      expect(isDefaultThreadDetailsVisibility({ ...visibility, servers: false }, context)).toBe(
        false,
      );
    });

    it("ignores hidden preferences on the coordinator thread", () => {
      const context = { isCoordinatorThread: true };
      expect(
        isDefaultThreadDetailsVisibility(resolveThreadDetailsVisibility(hidden, context), context),
      ).toBe(true);
    });

    it("stores its choice on the coordinator thread and refuses to store one elsewhere", () => {
      expect(
        setThreadDetailsItem(noChoices, coordinator, false, { isCoordinatorThread: true }),
      ).toEqual({
        coordinator: false,
      });
      expect(setThreadDetailsItem(noChoices, coordinator, false)).toEqual({ coordinator: false });
      expect(
        setThreadDetailsItem(noChoices, coordinator, false, { isCoordinatorThread: false }),
      ).toEqual({});
      expect(
        setThreadDetailsItem(hidden, coordinator, true, { isCoordinatorThread: true }),
      ).toEqual({});
    });
  });
});
