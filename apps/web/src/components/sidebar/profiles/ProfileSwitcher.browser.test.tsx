import "~/index.css";

import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type SidebarProfile,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../../test/render";
import { environmentCatalog } from "../../../connection/catalog";
import { connectionAtomRuntime } from "../../../connection/runtime";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "../../../hooks/useSettings";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../../rpc/atomRegistry";
import { serverEnvironment } from "../../../state/server";
import { ProfileSwitcher, type ProfileSwitcherItem } from "./ProfileSwitcher";

const HOME = EnvironmentId.make("home");
const NOW = new Date(2026, 11, 14, 12, 50).getTime();
const HEARD = new Date(2026, 11, 14, 12, 3);

const PERSONAL: SidebarProfile = {
  id: "personal",
  name: "Personal",
  icon: "house",
  iconColor: "violet",
  theme: "t3-chat",
  environmentIds: [HOME],
  coordinatorEnvironmentId: null,
};
const WORK: SidebarProfile = { ...PERSONAL, id: "work", name: "Work", icon: "briefcase" };

const item = (
  profile: SidebarProfile,
  overrides: Partial<ProfileSwitcherItem> = {},
): ProfileSwitcherItem => ({ profile, waitingCount: 0, lostSince: null, ...overrides });

const releases: Array<() => void> = [];

// Stands in for what the server last sent; the real atom is rebuilt from its live connection.
const config = Atom.make<unknown>(null);

function seed<A>(atom: Atom.Atom<A>, value: A) {
  // Skipping the atom's own first run keeps the real connection from replacing the value.
  // The registry's types leave that second argument out.
  const node = appAtomRegistry.ensureNode(atom) as unknown as {
    setInitialValue: (value: A, skipInitialRun: boolean) => void;
  };
  node.setInitialValue(value, true);
  releases.push(appAtomRegistry.mount(atom));
}

function Switcher(props: {
  items: ReadonlyArray<ProfileSwitcherItem>;
  switchTo: (profileId: string) => void;
}) {
  const [activeId, setActiveId] = useState("personal");
  return (
    <ProfileSwitcher
      items={props.items}
      activeId={activeId}
      nowMs={NOW}
      switchTo={(profileId) => {
        props.switchTo(profileId);
        setActiveId(profileId);
      }}
    />
  );
}

async function openSwitcher(
  items: ReadonlyArray<ProfileSwitcherItem>,
  options: {
    width?: number;
    switchTo?: (profileId: string) => void;
    timestampFormat?: "12-hour" | "24-hour";
  } = {},
) {
  const { width = 320, switchTo = () => {}, timestampFormat = "24-hour" } = options;
  localStorage.clear();
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, timestampFormat });
  appAtomRegistry.reset();
  // No connection starts, so the values below are what the server last sent.
  seed(connectionAtomRuntime, AsyncResult.initial());
  seed(
    environmentCatalog.catalogAtom,
    AsyncResult.success({
      isReady: true,
      entries: new Map([
        [
          HOME,
          {
            target: new PrimaryConnectionTarget({
              environmentId: HOME,
              label: "Desk",
              httpBaseUrl: "http://home.test",
              wsBaseUrl: "ws://home.test",
            }),
            profile: Option.none(),
            enabled: true,
          },
        ],
      ]),
    }),
  );
  seed(config, {
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      sidebarProfiles: items.map(({ profile }) => profile),
    },
    environment: { capabilities: {} },
    providers: [],
  });
  const configSpy = vi
    .spyOn(serverEnvironment, "configValueAtom")
    .mockImplementation(() => config as never);
  releases.push(() => configSpy.mockRestore());
  await using stack = new AsyncDisposableStack();
  stack.defer(() => {
    for (const release of releases.splice(0)) release();
    __resetClientSettingsPersistenceForTests();
  });
  stack.use(
    await render(
      <AppAtomRegistryProvider>
        <div style={{ width }}>
          <Switcher items={items} switchTo={switchTo} />
        </div>
      </AppAtomRegistryProvider>,
    ),
  );
  return stack.move();
}

const workspace = (name: string) => page.getByRole("button", { name, exact: true });
const editButton = () => workspace("Edit workspace");
const editor = () => page.getByRole("dialog");

describe("ProfileSwitcher", () => {
  it("switches to the workspace that is clicked, and not to the open one", async () => {
    const switchTo = vi.fn();
    await using _screen = await openSwitcher([item(PERSONAL), item(WORK)], { switchTo });
    await expect.element(page.getByRole("group", { name: "Workspace" })).toBeVisible();
    await userEvent.click(workspace("Personal"));
    expect(switchTo.mock.calls).toEqual([]);
    await expect.element(workspace("Personal")).toHaveAttribute("aria-pressed", "true");

    await userEvent.click(workspace("Work"));
    expect(switchTo.mock.calls).toEqual([["work"]]);
    await expect.element(workspace("Work")).toHaveAttribute("aria-pressed", "true");
  });

  it.each([
    { state: { waitingCount: 1 }, name: "Work, 1 waiting", text: "Work1" },
    { state: { waitingCount: 2 }, name: "Work, 2 waiting", text: "Work2" },
    { state: { waitingCount: 0 }, name: "Work", text: "Work" },
    { state: { waitingCount: null }, name: "Work", text: "Work" },
    {
      state: { waitingCount: 1, lostSince: HEARD },
      name: "Work, last heard 12:03, 1 waiting then",
      text: "Work12:03",
    },
    {
      state: { waitingCount: 0, lostSince: HEARD },
      name: "Work, last heard 12:03",
      text: "Work12:03",
    },
  ])("shows '$text' and is named '$name'", async ({ state, name, text }) => {
    await using _screen = await openSwitcher([item(PERSONAL), item(WORK, state)]);
    await expect.element(workspace(name)).toBeVisible();
    expect(workspace(name).element().textContent).toBe(text);
    await userEvent.click(workspace(name));
    await expect.element(workspace(name)).toHaveAttribute("aria-pressed", "true");
    expect(workspace(name).element().textContent).toBe("lostSince" in state ? "Work12:03" : "Work");
  });

  const tab = (name: string) => page.getByRole("button", { name: new RegExp(`^${name}\\b`) });
  const nameOf = (name: string) => tab(name).element().querySelector("span.truncate")!;
  // Chrome draws an ellipsis for under a pixel of overflow, which `scrollWidth` rounds away.
  function isWhole(part: Element) {
    const text = document.createRange();
    text.selectNodeContents(part);
    return text.getBoundingClientRect().width <= part.getBoundingClientRect().width + 0.01;
  }
  async function resizeViewport(width: number, height: number) {
    const { innerWidth, innerHeight } = window;
    await page.viewport(width, height);
    return { [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight) };
  }

  // The row is 16px narrower than the sidebar around it.
  const atSidebarWidths = [248, 256, 300].flatMap((sidebar) =>
    ["Personal", "Work"].map((open) => ({ sidebar, open })),
  );

  it.each(atSidebarWidths)(
    "shows both names whole in a $sidebar px sidebar with $open open",
    async ({ sidebar, open }) => {
      await using _window = await resizeViewport(1280, 800);
      await using _screen = await openSwitcher([item(PERSONAL, { waitingCount: 2 }), item(WORK)], {
        width: sidebar - 16,
      });
      await userEvent.click(tab(open));
      expect(isWhole(nameOf("Personal"))).toBe(true);
      expect(isWhole(nameOf("Work"))).toBe(true);
      expectItemsInsideRow();
    },
  );

  it.each(atSidebarWidths)(
    "keeps the lost workspace's name and time whole in a $sidebar px sidebar with $open open",
    async ({ sidebar, open }) => {
      await using _window = await resizeViewport(1280, 800);
      await using _screen = await openSwitcher(
        [item(PERSONAL, { waitingCount: 2 }), item(WORK, { lostSince: HEARD })],
        { width: sidebar - 16, timestampFormat: "12-hour" },
      );
      await userEvent.click(tab(open));
      expect(isWhole(nameOf("Work"))).toBe(true);
      expect(isWhole(tab("Work").element().querySelector("span.tabular-nums > span")!)).toBe(true);
      // Only the narrower two are out of room for the other name.
      if (sidebar === 300) expect(isWhole(nameOf("Personal"))).toBe(true);
      expectItemsInsideRow();
    },
  );

  it("cuts an old time off before the lost workspace's name", async () => {
    await using _window = await resizeViewport(1280, 800);
    await using _screen = await openSwitcher(
      [
        item(PERSONAL, { waitingCount: 2 }),
        item(WORK, { lostSince: new Date(2026, 11, 13, 12, 3) }),
      ],
      { width: 232, timestampFormat: "12-hour" },
    );
    await userEvent.click(tab("Work"));
    expect(isWhole(nameOf("Work"))).toBe(true);
    expectItemsInsideRow();
  });

  it("truncates a long name before the count, and keeps the edit button off it", async () => {
    const name = "A workspace with a very long name";
    await using _screen = await openSwitcher(
      [item({ ...PERSONAL, name }, { waitingCount: 12 }), item(WORK, { waitingCount: 3 })],
      { width: 240 },
    );
    await userEvent.click(workspace("Work, 3 waiting"));
    const inactive = workspace(`${name}, 12 waiting`).element();
    const label = nameOf(name);
    const count = inactive.querySelector("[data-slot=badge]")!;
    expect(label.scrollWidth).toBeGreaterThan(label.clientWidth);
    expect(isWhole(nameOf("Work"))).toBe(true);
    expect(count.textContent).toBe("12");
    expect(count.getBoundingClientRect().right).toBeLessThanOrEqual(
      inactive.getBoundingClientRect().right,
    );
    expect(count.scrollWidth).toBeLessThanOrEqual(count.clientWidth);
    expect(editButton().element().getBoundingClientRect().left).toBeGreaterThanOrEqual(
      workspace("Work, 3 waiting").element().getBoundingClientRect().right,
    );
  });

  // 240px has no room for "Personal projects" beside Work and its count; 280px has.
  it.each([
    { selected: "Personal projects", other: "Work", width: 240, whole: false },
    { selected: "Personal projects", other: "Work", width: 280, whole: true },
    { selected: "A workspace with a very long name", other: "Work", width: 240, whole: false },
    { selected: "Personal", other: "Company", width: 240, whole: true },
  ])(
    "keeps '$other' and its count whole beside '$selected' in $width px",
    async ({ selected, other, width, whole }) => {
      await using _window = await resizeViewport(1280, 800);
      await using _screen = await openSwitcher(
        [
          item({ ...PERSONAL, name: selected }),
          item({ ...WORK, name: other }, { waitingCount: 3 }),
        ],
        { width },
      );
      await expect.element(tab(selected)).toHaveAttribute("aria-pressed", "true");
      expect(isWhole(nameOf(other))).toBe(true);
      expect(isWhole(nameOf(selected))).toBe(whole);
      const badge = tab(other).element().querySelector("[data-slot=badge]")!;
      expect(badge.getBoundingClientRect().right).toBeLessThanOrEqual(
        tab(other).element().getBoundingClientRect().right,
      );
      expectItemsInsideRow();
    },
  );

  it("wraps three workspaces before a long selected name is cut off", async () => {
    const name = "Personal side projects";
    const lab: SidebarProfile = { ...PERSONAL, id: "lab", name: "Lab", icon: "cpu" };
    await using _window = await resizeViewport(1280, 800);
    await using _screen = await openSwitcher(
      [item({ ...PERSONAL, name }), item(WORK, { waitingCount: 3 }), item(lab)],
      { width: 240 },
    );
    expect(isWhole(nameOf(name))).toBe(true);
    const tabs = expectItemsInsideRow();
    expect(new Set(tabs.map((button) => button.getBoundingClientRect().top)).size).toBe(2);
  });

  it("keeps a compact workspace's accessible name without a waiting count", async () => {
    const lab: SidebarProfile = { ...PERSONAL, id: "lab", name: "Lab", icon: "cpu" };
    await using _screen = await openSwitcher([
      item(PERSONAL),
      item(WORK),
      item(lab, { waitingCount: null }),
    ]);
    for (const name of ["Work", "Lab"]) {
      await expect.element(workspace(name)).toBeVisible();
      expect(workspace(name).element().textContent).toBe("");
    }
    await userEvent.click(workspace("Lab"));
    await userEvent.click(editButton());
    await expect.element(page.getByRole("textbox", { name: "Name" })).toHaveValue("Lab");
  });

  it("opens the workspace's options when it is the only workspace", async () => {
    await using _screen = await openSwitcher([item(PERSONAL)]);
    await userEvent.click(editButton());
    await expect.element(page.getByRole("textbox", { name: "Name" })).toHaveValue("Personal");
  });

  it("draws a clock over only the out-of-contact workspace's compact tab", async () => {
    const lab: SidebarProfile = { ...PERSONAL, id: "lab", name: "Lab", icon: "cpu" };
    await using _screen = await openSwitcher(
      [item(PERSONAL), item(WORK, { lostSince: HEARD }), item(lab)],
      { width: 240 },
    );
    const lost = workspace("Work, last heard 12:03").element();
    const clock = lost.querySelector<SVGElement>("svg.lucide-clock")!;
    await expect.element(clock).toBeVisible();
    const box = lost.getBoundingClientRect();
    expect(clock.getBoundingClientRect().left).toBeGreaterThanOrEqual(box.left - 0.5);
    expect(clock.getBoundingClientRect().right).toBeLessThanOrEqual(box.right + 0.5);
    for (const name of ["Personal", "Lab"]) {
      expect(workspace(name).element().querySelector("svg.lucide-clock")).toBeNull();
    }
  });

  /** No item's content leaves it, and no item or button covers its neighbour. */
  function expectItemsInsideRow() {
    const row = page.getByRole("group", { name: "Workspace" }).element();
    const buttons = [...row.querySelectorAll("button")];
    let edge = row.getBoundingClientRect().left;
    let top = -Infinity;
    for (const button of buttons) {
      const box = button.getBoundingClientRect();
      // A crowded switcher wraps, so each line starts over at the left.
      if (box.top >= top + box.height) edge = row.getBoundingClientRect().left;
      top = box.top;
      expect(box.left).toBeGreaterThanOrEqual(edge - 0.5);
      // Content an item clips cannot cover anything.
      if (getComputedStyle(button).overflowX === "visible") {
        for (const part of button.querySelectorAll(":scope > *, :scope > * > *")) {
          expect(part.getBoundingClientRect().right).toBeLessThanOrEqual(box.right + 0.5);
        }
      }
      edge = box.right;
      expect(edge).toBeLessThanOrEqual(row.getBoundingClientRect().right + 0.5);
    }
    return buttons;
  }

  it.each([
    { state: "in contact", lostSince: null },
    { state: "out of contact", lostSince: HEARD },
  ])("keeps four workspaces $state inside a narrow row", async ({ lostSince }) => {
    const items = ["personal", "work", "lab", "school"].map((id) =>
      item({ ...PERSONAL, id, name: id }, { waitingCount: 3, lostSince }),
    );
    await using _screen = await openSwitcher(items, { width: 240 });
    expect(expectItemsInsideRow()).toHaveLength(4);
  });

  // 192px is the row inside the sidebar at its 208px minimum width.
  it.each([
    { state: "in contact", lost: null },
    { state: "with another out of contact", lost: "work" },
    { state: "itself out of contact", lost: "personal" },
  ])("keeps the open one of three workspaces whole, $state", async ({ lost }) => {
    const lab: SidebarProfile = { ...PERSONAL, id: "lab", name: "Lab", icon: "cpu" };
    const items = [PERSONAL, WORK, lab].map((profile) =>
      item(profile, { waitingCount: 3, lostSince: profile.id === lost ? HEARD : null }),
    );
    await using _window = await resizeViewport(390, 844);
    await using _screen = await openSwitcher(items, { width: 192 });
    const tabs = expectItemsInsideRow();
    expect(tabs).toHaveLength(3);
    expect(new Set(tabs.map((button) => button.getBoundingClientRect().top)).size).toBe(1);
    const workLabel =
      lost === "work" ? "Work, last heard 12:03, 3 waiting then" : "Work, 3 waiting";
    const personalLabel =
      lost === "personal" ? "Personal, last heard 12:03, 3 waiting then" : "Personal, 3 waiting";
    expect(isWhole(nameOf("Personal"))).toBe(true);
    expect(workspace(personalLabel).element().textContent).toBe("Personal");
    expect(workspace(workLabel).element().textContent).toBe("3");
    expect(workspace("Lab, 3 waiting").element().textContent).toBe("3");
    const open = page.getByRole("button", { pressed: true }).element();
    const box = open.getBoundingClientRect();
    const parts = open.querySelectorAll("svg, [data-slot=badge], span.tabular-nums > span");
    // The icon, plus the out-of-contact clock when the open one is lost; D2 leaves it no count.
    expect(parts).toHaveLength(lost === "personal" ? 2 : 1);
    for (const part of parts) {
      expect(part.getBoundingClientRect().width).toBeGreaterThan(0);
      expect(part.getBoundingClientRect().left).toBeGreaterThanOrEqual(box.left - 0.5);
      expect(part.getBoundingClientRect().right).toBeLessThanOrEqual(box.right + 0.5);
      expect(part.scrollWidth).toBeLessThanOrEqual(part.clientWidth);
    }
    await userEvent.hover(workspace(workLabel));
    await expect.element(page.getByText(workLabel, { exact: true })).toBeVisible();

    await userEvent.click(workspace(workLabel));
    await expect.element(workspace(workLabel)).toHaveAttribute("aria-pressed", "true");
    expect(workspace(workLabel).element().textContent).toBe("Work");
    expect(workspace(personalLabel).element().textContent).toBe("3");
    expect(workspace("Lab, 3 waiting").element().textContent).toBe("3");
  });

  it("keeps the seven inactive two-digit counts whole with eight workspaces", async () => {
    const items = Array.from({ length: 8 }, (_, index) =>
      item(index === 0 ? PERSONAL : { ...PERSONAL, id: `other-${index}` }, { waitingCount: 12 }),
    );
    await using _screen = await openSwitcher(items, { width: 224 });
    const buttons = expectItemsInsideRow();
    expect(buttons.map((button) => button.textContent)).toEqual([
      "Personal",
      "12",
      "12",
      "12",
      "12",
      "12",
      "12",
      "12",
    ]);
    for (const button of buttons.slice(1)) {
      const badge = button.querySelector("[data-slot=badge]")!;
      const box = button.getBoundingClientRect();
      expect(badge.getBoundingClientRect().left).toBeGreaterThanOrEqual(box.left - 0.5);
      expect(badge.getBoundingClientRect().right).toBeLessThanOrEqual(box.right + 0.5);
    }
  });

  const lastNight = new Date(2026, 11, 13, 12, 3);
  it.each(
    [
      { when: "a 24-hour time", format: "24-hour", heard: HEARD, whole: true },
      { when: "a 12-hour time", format: "12-hour", heard: HEARD, whole: true },
      // Too long for a narrow sidebar, so it is cut off inside its item.
      { when: "yesterday's time", format: "12-hour", heard: lastNight, whole: false },
    ].flatMap((time) => ["personal", "work"].map((lost) => ({ ...time, lost }))),
  )("keeps $when inside the $lost item of a narrow row", async ({ format, heard, whole, lost }) => {
    const items = [PERSONAL, WORK].map((profile) =>
      item(profile, { waitingCount: 12, lostSince: profile.id === lost ? heard : null }),
    );
    await using _screen = await openSwitcher(items, {
      width: 240,
      timestampFormat: format as "12-hour" | "24-hour",
    });
    const buttons = expectItemsInsideRow();
    expect(buttons).toHaveLength(2);
    for (const button of buttons) {
      const tail = button.querySelector(":scope > span:last-of-type")!;
      const text = tail.querySelector("span") ?? tail;
      if (whole) expect(text.scrollWidth).toBeLessThanOrEqual(text.clientWidth);
      expect(text.getBoundingClientRect().width).toBeGreaterThan(0);
    }
  });

  it("keeps one edit button at the end and shows the count only on the inactive workspace", async () => {
    await using _screen = await openSwitcher([
      item(PERSONAL, { waitingCount: 2 }),
      item(WORK, { waitingCount: 3 }),
    ]);
    const personal = workspace("Personal, 2 waiting");
    const work = workspace("Work, 3 waiting");
    const row = page.getByRole("group", { name: "Workspace" }).element().parentElement!;
    const buttons = () => [...row.querySelectorAll("button")];
    const expectOrder = () => {
      expect(buttons()).toEqual([personal.element(), work.element(), editButton().element()]);
      expect(editButton().element().getBoundingClientRect().left).toBeGreaterThanOrEqual(
        work.element().getBoundingClientRect().right,
      );
    };
    expectOrder();
    expect(buttons().map((button) => button.textContent)).toEqual(["Personal", "Work3", ""]);

    await userEvent.click(work);
    await expect.element(work).toHaveAttribute("aria-pressed", "true");
    expectOrder();
    expect(buttons().map((button) => button.textContent)).toEqual(["Personal2", "Work", ""]);
  });

  it("edits the open workspace and gives focus back to the button on Escape", async () => {
    await using _screen = await openSwitcher([item(PERSONAL), item(WORK)]);
    const name = page.getByRole("textbox", { name: "Name" });
    await userEvent.click(editButton());
    await expect.element(editor()).toHaveAccessibleName("Edit workspace");
    await expect.element(name).toHaveValue("Personal");
    await userEvent.keyboard("{Escape}");
    await expect.element(editor()).not.toBeInTheDocument();

    await userEvent.click(workspace("Work"));
    await userEvent.click(editButton());
    await expect.element(editor()).toHaveAccessibleName("Edit workspace");
    await expect.element(name).toHaveValue("Work");
    // Arrow keys belong to the field, not to the workspace toggle behind it.
    await userEvent.click(name);
    await userEvent.keyboard("{ArrowLeft}");
    await expect.element(name).toHaveFocus();

    await userEvent.keyboard("{Escape}");
    await expect.element(editor()).not.toBeInTheDocument();
    await expect.element(editButton()).toHaveFocus();
  });
});
