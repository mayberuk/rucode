import { EnvironmentId, ThreadId, type ContextMenuItem } from "@t3tools/contracts";
import { OrbitIcon, ScrollTextIcon } from "lucide-react";
import type { ReactElement } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import type { ThreadActionMenuId } from "./threadActionMenu.logic";

const menu = vi.hoisted(() => ({
  items: [] as ReadonlyArray<unknown>,
  run: vi.fn(),
}));
vi.mock("../hooks/useThreadActionMenu", () => ({
  useThreadActionMenu: () => ({
    openMenu: () => {},
    closeMenu: () => {},
    readMenu: () => ({ items: menu.items, run: menu.run }),
  }),
}));

import { useCommandPaletteThreadActions } from "./CommandPaletteThreadActions";

const rows = () =>
  useCommandPaletteThreadActions({
    threadRef: { environmentId: EnvironmentId.make("local"), threadId: ThreadId.make("thread") },
    projectCwd: null,
  });

describe("palette rows for a pair's controls", () => {
  const items: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> = [
    { id: "pair-pause-supervision", label: "Pause supervision", icon: "pause" },
    { id: "pair-check-in", label: "Check in now", icon: "calendar-clock", disabled: true },
    { id: "pair-stop", label: "Stop pair", icon: "circle-stop" },
    {
      id: "pair-settle",
      label: "Settle pair",
      icon: "archive",
      disabled: true,
      detail: "After it stops",
    },
    { id: "archive", label: "Archive", icon: "archive" },
  ];

  it("keeps the menu's order and disabled state, and matches a search for pair", () => {
    menu.items = items;
    const found = rows();
    expect(found.map((row) => [row.value, row.disabled === true])).toEqual([
      ["thread-action:pair-pause-supervision", false],
      ["thread-action:pair-check-in", true],
      ["thread-action:pair-stop", false],
      ["thread-action:pair-settle", true],
      ["thread-action:archive", false],
    ]);
    expect(found.map((row) => row.searchTerms)).toEqual([
      ["pair"],
      ["pair"],
      ["pair"],
      ["pair"],
      [],
    ]);
    expect(found[3]).toMatchObject({ description: "After it stops" });
  });

  it("runs the chosen pair action through the menu's runner", () => {
    menu.items = items;
    menu.run.mockClear();
    const stop = rows().find((row) => row.value === "thread-action:pair-stop");
    if (stop?.kind !== "action") throw new Error("expected an action row");
    void stop.run();
    expect(menu.run).toHaveBeenCalledExactlyOnceWith("pair-stop");
  });
});

describe("palette row for Recap", () => {
  it("lists Recap with its icon and the thread.recap shortcut, and runs it through the menu", () => {
    menu.items = [{ id: "recap", label: "Recap", icon: "scroll-text" }];
    menu.run.mockClear();
    const [row] = rows();
    if (row?.kind !== "action") throw new Error("expected an action row");
    expect(row).toMatchObject({
      value: "thread-action:recap",
      title: "Recap",
      shortcutCommand: "thread.recap",
    });
    expect((row.icon as ReactElement).type).toBe(ScrollTextIcon);
    void row.run();
    expect(menu.run).toHaveBeenCalledExactlyOnceWith("recap");
  });
});

describe("palette rows for the coordinator actions", () => {
  const items: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> = [
    { id: "coordinate-thread", label: "Coordinate this", icon: "orbit" },
    { id: "stop-coordinating", label: "Stop coordinating", icon: "orbit" },
    { id: "archive", label: "Archive", icon: "archive" },
  ];

  it("lists each action under its title, draws the orbit icon and matches a search for coordinator", () => {
    menu.items = items;
    const found = rows();
    expect(found.map((row) => [row.value, row.title, row.searchTerms])).toEqual([
      ["thread-action:coordinate-thread", "Coordinate this", ["coordinator"]],
      ["thread-action:stop-coordinating", "Stop coordinating", ["coordinator"]],
      ["thread-action:archive", "Archive", []],
    ]);
    expect(found.slice(0, 2).map((row) => (row.icon as ReactElement).type)).toEqual([
      OrbitIcon,
      OrbitIcon,
    ]);
  });

  it("draws no icon for an id the palette has no icon for", () => {
    menu.items = [{ id: "coordinate-thread", label: "Coordinate this", icon: "not-an-icon" }];
    expect(rows()[0]?.icon).toBeNull();
  });

  it.each(["coordinate-thread", "stop-coordinating"] as const)(
    "runs %s through the menu's runner",
    (id) => {
      menu.items = items;
      menu.run.mockClear();
      const row = rows().find((candidate) => candidate.value === `thread-action:${id}`);
      if (row?.kind !== "action") throw new Error("expected an action row");
      void row.run();
      expect(menu.run).toHaveBeenCalledExactlyOnceWith(id);
    },
  );
});
