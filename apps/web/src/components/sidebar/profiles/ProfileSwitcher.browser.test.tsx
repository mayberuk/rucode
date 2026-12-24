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
  options: { width?: number; switchTo?: (profileId: string) => void } = {},
) {
  const { width = 320, switchTo = () => {} } = options;
  localStorage.clear();
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, timestampFormat: "24-hour" });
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
  });

  it("truncates a long name before the count, and keeps the edit button off it", async () => {
    const name = "A workspace with a very long name";
    await using _screen = await openSwitcher(
      [item({ ...PERSONAL, name }, { waitingCount: 12 }), item(WORK, { waitingCount: 3 })],
      { width: 240 },
    );
    const open = workspace(`${name}, 12 waiting`).element();
    const [label, count] = [...open.querySelectorAll(":scope > span")];
    expect(label!.scrollWidth).toBeGreaterThan(label!.clientWidth);
    expect(count!.textContent).toBe("12");
    expect(count!.getBoundingClientRect().right).toBeLessThanOrEqual(
      open.getBoundingClientRect().right,
    );
    expect(count!.scrollWidth).toBeLessThanOrEqual(count!.clientWidth);
    expect(editButton().element().getBoundingClientRect().left).toBeGreaterThanOrEqual(
      open.getBoundingClientRect().right,
    );
  });

  it("puts one edit button on the open workspace", async () => {
    await using _screen = await openSwitcher([item(PERSONAL), item(WORK)]);
    const besideOpen = (name: string) =>
      workspace(name).element().parentElement!.contains(editButton().element());
    expect(editButton().elements()).toHaveLength(1);
    expect(besideOpen("Personal")).toBe(true);
    await userEvent.click(workspace("Work"));
    await vi.waitFor(() => expect(besideOpen("Work")).toBe(true));
    expect(editButton().elements()).toHaveLength(1);
  });

  it("edits the open workspace and gives focus back to the button on Escape", async () => {
    await using _screen = await openSwitcher([item(PERSONAL), item(WORK)]);
    await userEvent.click(workspace("Work"));
    await userEvent.click(editButton());
    await expect.element(editor()).toHaveAccessibleName("Edit workspace");
    const name = page.getByRole("textbox", { name: "Name" });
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
