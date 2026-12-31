import "~/index.css";

import { PrimaryConnectionTarget, RelayConnectionTarget } from "@t3tools/client-runtime/connection";
import { AuthOrchestrationReadScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettingsPatch,
  type SidebarProfile,
} from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { useCustomThemes } from "../../hooks/useCustomThemes";
import { setTheme, useTheme } from "../../hooks/useTheme";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { coordinatorSnapshotAtomFamily } from "../../rpc/coordinator";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { environmentThreadShells } from "../../state/threads";
import { activateProfile } from "../sidebar/profiles/activeProfile";
import { ToastProvider } from "../ui/toast";
import { ThemeLibrary } from "./ThemeSettings";
import { WorkspacesSettings } from "./WorkspacesSettings";

const HOME = EnvironmentId.make("home");
const OFFICE = EnvironmentId.make("office");

const MACHINES = {
  home: { id: HOME, machine: "Desk", login: "biruk" },
  office: { id: OFFICE, machine: "Devbox", login: "work" },
} as const;
type Machine = (typeof MACHINES)[keyof typeof MACHINES];
const BOTH: ReadonlyArray<Machine> = [MACHINES.home, MACHINES.office];

const PERSONAL: SidebarProfile = {
  id: "personal",
  name: "Personal",
  icon: "house",
  iconColor: "violet",
  theme: "t3-chat",
  environmentIds: [HOME],
  coordinatorEnvironmentId: null,
};
const WORK: SidebarProfile = {
  id: "work",
  name: "Work",
  icon: "briefcase",
  iconColor: "blue",
  theme: "ocean",
  environmentIds: [OFFICE],
  coordinatorEnvironmentId: null,
};

const releases: Array<() => void> = [];

// Stands in for what each server last sent; the real atom is rebuilt from its live connection.
const configs = new Map(BOTH.map(({ id }) => [id as EnvironmentId, Atom.make<unknown>(null)]));

const configOf = (machine: Machine, profiles: ReadonlyArray<SidebarProfile>) => ({
  settings: { ...DEFAULT_SERVER_SETTINGS, sidebarProfiles: profiles },
  environment: { capabilities: {}, host: { machineLabel: machine.machine } },
  host: { login: machine.login },
  providers: [],
});

function seed<A>(atom: Atom.Atom<A>, value: A) {
  // Skipping the atom's own first run keeps the real connection from replacing the value.
  // The registry's types leave that second argument out.
  const node = appAtomRegistry.ensureNode(atom) as unknown as {
    setInitialValue: (value: A, skipInitialRun: boolean) => void;
  };
  node.setInitialValue(value, true);
  releases.push(appAtomRegistry.mount(atom));
}

function pushProfiles(profiles: ReadonlyArray<SidebarProfile>) {
  return act(() => {
    for (const machine of BOTH) {
      appAtomRegistry.set(configs.get(machine.id)!, configOf(machine, profiles));
    }
  });
}

/** The server's side of a save: what arrived, and whether it was stored or refused. */
function server(answer: () => Promise<void> = () => Promise.resolve()) {
  const requests: Array<{
    environmentId: EnvironmentId;
    input: { patch: ServerSettingsPatch };
  }> = [];
  const spy = vi
    .spyOn(serverEnvironment.updateSettings, "run")
    .mockImplementation((_registry, request) => {
      requests.push(request);
      return Effect.promise(answer).pipe(
        Effect.as({ ...DEFAULT_SERVER_SETTINGS, ...request.input.patch } as never),
      );
    });
  return { requests, [Symbol.dispose]: () => spy.mockRestore() };
}

/** The requests one save sends: the whole list, to each connected server. */
const savedTo = (machines: ReadonlyArray<Machine>, profiles: ReadonlyArray<SidebarProfile>) =>
  machines.map(({ id }) => ({
    environmentId: id,
    input: { patch: { sidebarProfiles: profiles } },
  }));

interface Options {
  readonly profiles?: ReadonlyArray<SidebarProfile>;
  readonly machines?: ReadonlyArray<Machine>;
  readonly readOnly?: boolean;
  /** Known to this client but not connected, and not heard from. */
  readonly offline?: ReadonlyArray<EnvironmentId>;
  readonly coordinatorOn?: EnvironmentId;
  readonly connecting?: ReadonlyArray<EnvironmentId>;
  /** Connected, with its config not yet received. */
  readonly arriving?: ReadonlyArray<EnvironmentId>;
  /** The primary has lost contact, and this client still holds its last config. */
  readonly lostPrimary?: "offline" | "backoff" | "blocked" | "available";
}

function connectionState(
  phase: "connected" | "connecting" | "offline" | "backoff" | "blocked" | "available",
) {
  return AsyncResult.success({
    desired: true,
    network: "online" as const,
    phase,
    stage: null,
    attempt: 1,
    generation: 1,
    lastFailure: null,
    retryAt: null,
    refusedRouteIds: [],
  });
}

function seedServers({
  profiles = [],
  machines = BOTH,
  readOnly = false,
  offline = [],
  coordinatorOn,
  connecting = [],
  arriving = [],
  lostPrimary,
}: Options) {
  localStorage.clear();
  setTheme("t3-chat");
  appAtomRegistry.reset();
  // No connection starts, so the values below are what the servers last sent.
  seed(connectionAtomRuntime, AsyncResult.initial());
  seed(
    environmentCatalog.catalogAtom,
    AsyncResult.success({
      isReady: true,
      entries: new Map(
        machines.map(({ id }) => {
          const target =
            id === HOME
              ? new PrimaryConnectionTarget({
                  environmentId: id,
                  label: id,
                  httpBaseUrl: "http://home.test",
                  wsBaseUrl: "ws://home.test",
                })
              : new RelayConnectionTarget({ environmentId: id, label: id });
          return [id, { target, profile: Option.none(), enabled: true }];
        }),
      ),
    }),
  );
  for (const machine of machines) {
    const lost = machine.id === HOME ? lostPrimary : undefined;
    const phase =
      lost ??
      (offline.includes(machine.id)
        ? "offline"
        : connecting.includes(machine.id)
          ? "connecting"
          : "connected");
    seed(environmentCatalog.stateAtom(machine.id), connectionState(phase));
    const heard = lost !== undefined || (phase === "connected" && !arriving.includes(machine.id));
    seed(configs.get(machine.id)!, heard ? configOf(machine, profiles) : null);
  }
  if (coordinatorOn) {
    seed(
      coordinatorSnapshotAtomFamily({ environmentId: coordinatorOn, input: {} }),
      AsyncResult.success({ coordinatorThreadId: ThreadId.make("lead"), profile: null } as never),
    );
  }
  // The real session atom refetches on mount, so a seeded value would not last.
  const session = Atom.make(
    AsyncResult.success({
      authenticated: true,
      scopes: readOnly
        ? [AuthOrchestrationReadScope]
        : [AuthOrchestrationReadScope, AuthSettingsWriteScope],
    }),
  );
  const sessionSpy = vi
    .spyOn(environmentSession, "sessionStateAtom")
    .mockImplementation(() => session as never);
  releases.push(() => sessionSpy.mockRestore());
  const configSpy = vi
    .spyOn(serverEnvironment, "configValueAtom")
    .mockImplementation((id) => configs.get(id!) as never);
  releases.push(() => configSpy.mockRestore());
}

async function mount(ui: React.ReactElement) {
  await using stack = new AsyncDisposableStack();
  stack.defer(() => {
    for (const release of releases.splice(0)) release();
  });
  const screen = stack.use(
    await render(
      <AppAtomRegistryProvider>
        <ToastProvider>{ui}</ToastProvider>
      </AppAtomRegistryProvider>,
    ),
  );
  const mounted = stack.move();
  return { ...screen, [Symbol.asyncDispose]: () => mounted.disposeAsync() };
}

function Settings({ isReady }: { isReady?: boolean }) {
  const environments = useEnvironments();
  return (
    <WorkspacesSettings
      environments={environments.environments}
      isReady={isReady ?? environments.isReady}
    />
  );
}

function open(options: Options = {}) {
  seedServers(options);
  return mount(<Settings />);
}

const button = (name: string | RegExp) =>
  page.getByRole("button", { name, ...(typeof name === "string" ? { exact: true } : {}) });
const setUp = () => button("Set up workspaces");
const row = (name: string) => button(new RegExp(`^${name}\\b.* · `));
const dialog = () => page.getByRole("alertdialog");
const says = (text: string) => dialog().getByText(text, { exact: true });

describe("WorkspacesSettings", () => {
  it.each([
    { logins: "one login", options: { machines: [MACHINES.home] }, saved: [PERSONAL] },
    { logins: "two logins", options: {}, saved: [PERSONAL, WORK] },
    {
      logins: "a second login that runs a coordinator",
      options: { coordinatorOn: OFFICE },
      saved: [PERSONAL, { ...WORK, coordinatorEnvironmentId: OFFICE }],
    },
    { logins: "the other login offline", options: { offline: [OFFICE] }, saved: [PERSONAL] },
  ])("sets up from empty with $logins", async ({ options, saved }) => {
    using saves = server();
    await using _screen = await open(options);
    const connected = (options.machines ?? BOTH).filter(({ id }) => !options.offline?.includes(id));
    await expect
      .element(
        page.getByText(
          "Split the sidebar into workspaces, each with its own look, coordinator and machines.",
        ),
      )
      .toBeVisible();
    await userEvent.click(setUp());
    await vi.waitFor(() => expect(saves.requests).toEqual(savedTo(connected, saved)));
    await expect.element(row("Personal")).toHaveTextContent("PersonalDesk · biruk");
    if (saved.length === 2) {
      await expect.element(row("Work")).toHaveTextContent("WorkDevbox · work");
    } else {
      await expect.element(row("Work")).not.toBeInTheDocument();
    }
  });

  it("waits for the machine list before offering to set up", async () => {
    seedServers({});
    function Loading() {
      const [isReady, setReady] = useState(false);
      return (
        <>
          <Settings isReady={isReady} />
          <button type="button" onClick={() => setReady(true)}>
            arrive
          </button>
        </>
      );
    }
    await using _screen = await mount(<Loading />);
    await expect.element(button("Loading machines…")).toBeDisabled();
    await expect.element(setUp()).not.toBeInTheDocument();
    await userEvent.click(button("arrive"));
    await expect.element(setUp()).toBeEnabled();
  });

  it("waits for a machine that is still connecting", async () => {
    await using _screen = await open({ connecting: [OFFICE] });
    await expect.element(button("Loading machines…")).toBeDisabled();
    await expect.element(setUp()).not.toBeInTheDocument();
  });

  it("waits for a connected machine whose config is still arriving", async () => {
    await using _screen = await open({ arriving: [OFFICE] });
    await expect.element(button("Loading machines…")).toBeDisabled();
    await expect.element(setUp()).not.toBeInTheDocument();

    await act(() => appAtomRegistry.set(configs.get(OFFICE)!, configOf(MACHINES.office, [])));
    await expect.element(setUp()).toBeEnabled();
  });

  it("does not offer to set up while the primary's list is unknown", async () => {
    await using _screen = await open({ offline: [HOME] });
    await expect.element(setUp()).toBeDisabled();
  });

  it.each(["offline", "backoff", "blocked", "available"] as const)(
    "does not offer to set up while the primary is %s, though its config is still held",
    async (lostPrimary) => {
      await using _screen = await open({ lostPrimary });
      await expect.element(setUp()).toBeDisabled();
    },
  );

  it("saves no list while the primary is disconnected, and says so", async () => {
    using saves = server();
    await using _screen = await open({ profiles: [PERSONAL, WORK], lostPrimary: "offline" });
    await userEvent.click(button("Make Work the default"));
    await expect.element(page.getByText("Setting not saved").first()).toBeVisible();
    expect(saves.requests).toEqual([]);
  });

  it("keeps the empty state after a refused save, then shows what the server has", async () => {
    const answer = Promise.withResolvers<void>();
    using saves = server(() => answer.promise);
    await using _screen = await open();
    await userEvent.click(setUp());
    await expect.element(row("Work")).toBeVisible();

    await act(() => answer.reject(new Error("connection lost")));
    await expect.element(setUp()).toBeEnabled();
    await expect.element(page.getByText("Setting not saved").first()).toBeVisible();

    // The save had been stored after all: the reconnected server says so, and nothing is resent.
    await pushProfiles([PERSONAL, WORK]);
    await expect.element(row("Work")).toBeVisible();
    await expect.element(setUp()).not.toBeInTheDocument();
    expect(saves.requests).toEqual(savedTo(BOTH, [PERSONAL, WORK]));
  });

  it("asks before removing, says where the threads go and saves only the list", async () => {
    using saves = server();
    await using _screen = await open({ profiles: [PERSONAL, WORK] });
    await userEvent.click(button("Remove Work"));
    await expect.element(says("Its threads move to Personal. Nothing is deleted.")).toBeVisible();
    await userEvent.click(button("Cancel"));
    await expect.element(dialog()).not.toBeInTheDocument();
    expect(saves.requests).toEqual([]);

    await userEvent.click(button("Remove Work"));
    await userEvent.click(button("Remove workspace"));
    await vi.waitFor(() => expect(saves.requests).toEqual(savedTo(BOTH, [PERSONAL])));
    await expect.element(row("Work")).not.toBeInTheDocument();
    await expect.element(row("Personal")).toBeVisible();
  });

  it("names the workspace each thread will land in, not only the default", async () => {
    const lab: SidebarProfile = { ...WORK, id: "lab", name: "Lab", environmentIds: [] };
    seedServers({ profiles: [PERSONAL, lab, WORK] });
    // Filed under Lab on the machine only Work lists, so it moves to Work.
    const shells = environmentThreadShells as { quietThreadShellsAtom: Atom.Atom<unknown> };
    const live = shells.quietThreadShellsAtom;
    shells.quietThreadShellsAtom = Atom.make([
      {
        environmentId: OFFICE,
        id: ThreadId.make("filed"),
        lineage: { parentThreadId: null },
        delegatedFrom: null,
        source: { tags: ["profile:lab"] },
      },
    ]);
    releases.push(() => {
      shells.quietThreadShellsAtom = live;
    });
    await using _screen = await mount(<Settings />);
    await userEvent.click(button("Remove Lab"));
    await expect.element(says("Its threads move to Work. Nothing is deleted.")).toBeVisible();
  });

  it("returns to the empty state when the last workspace is removed", async () => {
    using saves = server();
    await using _screen = await open({ profiles: [PERSONAL] });
    await userEvent.click(button("Remove Personal"));
    await expect
      .element(says("The sidebar goes back to how it was without workspaces. Nothing is deleted."))
      .toBeVisible();
    await userEvent.click(button("Remove workspace"));
    await vi.waitFor(() => expect(saves.requests).toEqual(savedTo(BOTH, [])));
    await expect.element(setUp()).toBeEnabled();
  });

  it("moves the workspace made default to the front", async () => {
    using saves = server();
    await using _screen = await open({ profiles: [PERSONAL, WORK] });
    await expect.element(button("Make Personal the default")).not.toBeInTheDocument();
    await userEvent.click(button("Make Work the default"));
    await vi.waitFor(() => expect(saves.requests).toEqual(savedTo(BOTH, [WORK, PERSONAL])));
    await expect.element(button("Make Personal the default")).toBeVisible();
    await expect.element(button("Make Work the default")).not.toBeInTheDocument();
  });

  it("opens the editor in place and closes it from the same row", async () => {
    await using _screen = await open({ profiles: [PERSONAL, WORK] });
    const name = page.getByRole("textbox", { name: "Name" });
    await userEvent.click(row("Work"));
    await expect.element(name).toHaveValue("Work");
    await userEvent.click(row("Work"));
    await expect.element(name).not.toBeInTheDocument();
  });

  it("adds a workspace with a fresh id and stops at eight", async () => {
    using saves = server();
    const seven = Array.from({ length: 7 }, (_, index) => ({
      ...PERSONAL,
      id: `w${index}`,
      name: `W${index}`,
      environmentIds: [],
    }));
    await using _screen = await open({ profiles: seven, machines: [MACHINES.home] });
    await userEvent.click(button("Add workspace"));
    await vi.waitFor(() => expect(saves.requests).toHaveLength(1));
    const saved = saves.requests[0]!.input.patch.sidebarProfiles!;
    expect(saved.slice(0, 7)).toEqual(seven);
    expect(saved.slice(7)).toEqual([
      {
        id: expect.stringMatching(/^[a-z0-9][a-z0-9-]{0,39}$/),
        name: "New workspace",
        icon: "folder",
        iconColor: "teal",
        theme: null,
        environmentIds: [],
        coordinatorEnvironmentId: null,
      },
    ]);
    expect(seven.map(({ id }) => id)).not.toContain(saved[7]!.id);
    await expect.element(page.getByRole("textbox", { name: "Name" })).toHaveValue("New workspace");
    await expect.element(button("Add workspace")).toBeDisabled();
    await expect.element(page.getByText(/You can have up to 8 workspaces/)).toBeVisible();
  });

  it.each([
    { state: "empty", profiles: [], control: "Set up workspaces" },
    { state: "saved", profiles: [PERSONAL, WORK], control: "Add workspace" },
  ])("shows the $state list disabled with the reason on read-only access", async (input) => {
    await using _screen = await open({ profiles: input.profiles, readOnly: true });
    await expect.element(button(input.control)).toBeInTheDocument();
    const inert = button(input.control).element().closest('[aria-disabled="true"]');
    expect(inert?.getAttribute("aria-description")).toBe(
      "This connection lacks permission to change settings on home.",
    );
    expect(button(input.control).element().closest("[inert]")).not.toBeNull();
    if (input.profiles.length > 0) {
      expect(button("Remove Work").element().closest("[inert]")).not.toBeNull();
    }
  });
});

function Themes() {
  const theme = useTheme();
  const customThemes = useCustomThemes();
  return (
    <ThemeLibrary
      {...theme}
      initialAppearance={theme.resolvedTheme}
      customThemes={customThemes}
      isImportOpen={false}
      onImportOpenChange={() => {}}
    />
  );
}

describe("picking a theme in settings", () => {
  async function openThemes(profiles: ReadonlyArray<SidebarProfile>) {
    seedServers({ profiles });
    activateProfile("work");
    return mount(<Themes />);
  }

  it("saves a whole theme on the open workspace only, and ignores a half", async () => {
    using saves = server();
    await using _screen = await openThemes([PERSONAL, WORK]);
    await userEvent.click(button(/^Use Iris theme/));
    const saved = [PERSONAL, { ...WORK, theme: "iris" }];
    await vi.waitFor(() => expect(saves.requests).toEqual(savedTo(BOTH, saved)));

    await userEvent.click(button("Use Grove dark mode"));
    await expect.element(button("Use Grove dark mode")).toHaveAttribute("aria-pressed", "true");
    // Restoring one default half also writes a whole preference underneath.
    await userEvent.click(button("Use RuCode dark mode"));
    await expect.element(button("Use RuCode dark mode")).toHaveAttribute("aria-pressed", "true");
    expect(saves.requests).toEqual(savedTo(BOTH, saved));
  });

  it("saves nothing when there are no workspaces", async () => {
    using saves = server();
    await using _screen = await openThemes([]);
    await userEvent.click(button(/^Use Iris theme/));
    await expect.element(button("Use Iris light mode")).toHaveAttribute("aria-pressed", "true");
    expect(saves.requests).toEqual([]);
  });
});
