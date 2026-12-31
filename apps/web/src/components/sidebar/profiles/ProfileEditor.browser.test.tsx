import "~/index.css";

import { PrimaryConnectionTarget, RelayConnectionTarget } from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentTheme } from "@t3tools/contracts/server";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettingsPatch,
  type SidebarProfile,
} from "@t3tools/contracts/settings";
import { BUILT_IN_THEMES } from "@t3tools/shared/themePalettes";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../../test/render";
import { environmentCatalog } from "../../../connection/catalog";
import { connectionAtomRuntime } from "../../../connection/runtime";
import { getThemeSnapshot, setTheme } from "../../../hooks/useTheme";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../../rpc/atomRegistry";
import { serverEnvironment } from "../../../state/server";
import { installCustomTheme, invalidateCustomThemes } from "../../../themePalette";
import { ToastProvider } from "../../ui/toast";
import { ProfileEditor } from "./ProfileEditor";

const HOME = EnvironmentId.make("home");
const OFFICE = EnvironmentId.make("office");
const LAB = EnvironmentId.make("lab");
const GONE = EnvironmentId.make("gone");

const PERSONAL: SidebarProfile = {
  id: "personal",
  name: "Personal",
  icon: "house",
  iconColor: "violet",
  theme: "t3-chat",
  environmentIds: [HOME, OFFICE],
  coordinatorEnvironmentId: null,
};
const WORK: SidebarProfile = {
  id: "work",
  name: "Work",
  icon: "briefcase",
  iconColor: "teal",
  theme: "ocean",
  environmentIds: [OFFICE],
  coordinatorEnvironmentId: OFFICE,
};

const MACHINES = [
  { id: HOME, machine: "Desk", login: "biruk" },
  { id: OFFICE, machine: "Devbox", login: "work" },
  { id: LAB, machine: "Lab", login: null },
] as const;

const configOf = (machine: (typeof MACHINES)[number], profiles: ReadonlyArray<SidebarProfile>) => ({
  settings: { ...DEFAULT_SERVER_SETTINGS, sidebarProfiles: profiles },
  environment: { capabilities: {}, host: { machineLabel: machine.machine } },
  host: machine.login === null ? undefined : { login: machine.login },
  providers: [],
});

const releases: Array<() => void> = [];

// Stands in for what each server last sent; the real atom is rebuilt from its live connection.
const configs = new Map(MACHINES.map(({ id }) => [id as EnvironmentId, Atom.make<unknown>(null)]));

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
    for (const machine of MACHINES) {
      appAtomRegistry.set(configs.get(machine.id)!, configOf(machine, profiles));
    }
  });
}

/** The server's side of a save: what arrived, and whether it was stored or refused. */
function server(answer: (environmentId: EnvironmentId) => Promise<void> = () => Promise.resolve()) {
  const requests: Array<{
    environmentId: EnvironmentId;
    input: { patch: ServerSettingsPatch };
  }> = [];
  const spy = vi
    .spyOn(serverEnvironment.updateSettings, "run")
    .mockImplementation((_registry, request) => {
      requests.push(request);
      return Effect.promise(() => answer(request.environmentId)).pipe(
        Effect.as({ ...DEFAULT_SERVER_SETTINGS, ...request.input.patch } as never),
      );
    });
  return { requests, [Symbol.dispose]: () => spy.mockRestore() };
}

/** The requests one save sends: the whole list, to each connected server. */
const savedToEveryServer = (profiles: ReadonlyArray<SidebarProfile>) =>
  [HOME, OFFICE].map((environmentId) => ({
    environmentId,
    input: { patch: { sidebarProfiles: profiles } },
  }));

async function openEditor(
  profileId = "personal",
  options: {
    profiles?: ReadonlyArray<SidebarProfile>;
    onClose?: () => void;
    offline?: boolean;
    environmentThemes?: ReadonlyArray<EnvironmentTheme>;
  } = {},
) {
  const { profiles = [PERSONAL, WORK], onClose, offline = false, environmentThemes } = options;
  localStorage.clear();
  invalidateCustomThemes();
  setTheme("t3-chat");
  appAtomRegistry.reset();
  // No connection starts, so the values below are what the servers last sent.
  seed(connectionAtomRuntime, AsyncResult.initial());
  seed(
    environmentCatalog.catalogAtom,
    AsyncResult.success({
      isReady: true,
      entries: new Map(
        MACHINES.map(({ id }) => {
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
  for (const machine of MACHINES) {
    seed(
      environmentCatalog.stateAtom(machine.id),
      AsyncResult.success({
        desired: true,
        network: "online",
        phase: offline || machine.id === LAB ? "offline" : "connected",
        stage: null,
        attempt: 1,
        generation: 1,
        lastFailure: null,
        retryAt: null,
        refusedRouteIds: [],
      }),
    );
    seed(configs.get(machine.id)!, {
      ...configOf(machine, profiles),
      ...(machine.id === HOME && environmentThemes ? { environmentThemes } : {}),
    });
  }
  const configSpy = vi
    .spyOn(serverEnvironment, "configValueAtom")
    .mockImplementation((id) => configs.get(id!) as never);
  releases.push(() => configSpy.mockRestore());
  await using stack = new AsyncDisposableStack();
  stack.defer(() => {
    for (const release of releases.splice(0)) release();
    localStorage.clear();
    invalidateCustomThemes();
  });
  const screen = stack.use(
    await render(
      <AppAtomRegistryProvider>
        <ToastProvider>
          <div className="w-72">
            <ProfileEditor profileId={profileId} {...(onClose ? { onClose } : {})} />
          </div>
        </ToastProvider>
      </AppAtomRegistryProvider>,
    ),
  );
  const mounted = stack.move();
  return { ...screen, [Symbol.asyncDispose]: () => mounted.disposeAsync() };
}

const nameField = () => page.getByRole("textbox", { name: "Name" });
const choice = (name: string) => page.getByRole("button", { name, exact: true });
const select = (name: string) => page.getByRole("combobox", { name });
const machine = (name: string) => page.getByRole("checkbox", { name });
const pressed = (name: string) =>
  expect.element(choice(name)).toHaveAttribute("aria-pressed", "true");

async function rename(name: string) {
  await userEvent.fill(nameField(), name);
  await userEvent.keyboard("{Enter}");
}

async function pick(field: string, option: string) {
  await userEvent.click(select(field));
  await userEvent.click(page.getByRole("option", { name: option }));
}

function watchCrossFades() {
  const started = vi.spyOn(document, "startViewTransition");
  return {
    /** How many cross-fades were asked for, once each has set its theme. */
    applied: async () => {
      await Promise.all(
        started.mock.results.map((result) => (result.value as ViewTransition).updateCallbackDone),
      );
      return started.mock.results.length;
    },
    [Symbol.dispose]: () => started.mockRestore(),
  };
}

describe("ProfileEditor", () => {
  it("saves each committed field as the whole list to every connected server", async () => {
    using saves = server();
    await using _screen = await openEditor();
    let expected = PERSONAL;
    const committed = async (change: Partial<SidebarProfile>) => {
      expected = { ...expected, ...change };
      await vi.waitFor(() => expect(saves.requests).toEqual(savedToEveryServer([expected, WORK])));
      saves.requests.length = 0;
    };

    await rename("  Home  ");
    await committed({ name: "Home" });
    await expect.element(nameField()).toHaveValue("Home");
    await userEvent.click(choice("Laptop"));
    await committed({ icon: "laptop" });
    await pressed("Laptop");
    await userEvent.click(choice("Green"));
    await committed({ iconColor: "green" });
    await pressed("Green");
    await pick("Theme", "Grove");
    await committed({ theme: "grove" });
    await expect.element(select("Theme")).toHaveTextContent("Grove");
    await pick("Coordinator runs on", "Desk · biruk");
    await committed({ coordinatorEnvironmentId: HOME });
    await expect.element(select("Coordinator runs on")).toHaveTextContent("Desk · biruk");
    await userEvent.click(machine("Lab"));
    await committed({ environmentIds: [HOME, OFFICE, LAB] });
    await expect.element(machine("Lab")).toBeChecked();
    await pick("Coordinator runs on", "No coordinator");
    await committed({ coordinatorEnvironmentId: null });
  });

  it("does not save a field that is pressed or committed unchanged", async () => {
    using saves = server();
    await using _screen = await openEditor();
    await rename("Personal ");
    await userEvent.click(choice("House"));
    await userEvent.click(choice("Violet"));
    await pressed("House");
    expect(saves.requests).toEqual([]);
  });

  it.each([
    { draft: "", message: "Enter a name." },
    { draft: "   ", message: "Enter a name." },
    { draft: "x".repeat(41), message: "Use 40 characters or fewer." },
  ])("refuses the name '$draft' beside the field and keeps the saved one", async (input) => {
    using saves = server();
    await using _screen = await openEditor();
    await rename(input.draft);
    await expect.element(page.getByRole("alert")).toHaveTextContent(input.message);
    await expect.element(nameField()).toHaveValue("Personal");
    await expect.element(nameField()).toHaveAttribute("aria-invalid", "true");
    expect(saves.requests).toEqual([]);

    await rename("x".repeat(40));
    await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
    await vi.waitFor(() =>
      expect(saves.requests).toEqual(
        savedToEveryServer([{ ...PERSONAL, name: "x".repeat(40) }, WORK]),
      ),
    );
  });

  it("shows the new value while saving and puts the old one back when the save fails", async () => {
    const answer = Promise.withResolvers<void>();
    using _saves = server(() => answer.promise);
    await using _screen = await openEditor();
    await rename("Home");
    await userEvent.click(choice("Rose"));
    await expect.element(nameField()).toHaveValue("Home");
    await pressed("Rose");

    await act(() => answer.reject(new Error("disk full")));
    await expect.element(nameField()).toHaveValue("Personal");
    await pressed("Violet");
    await expect.element(page.getByText("Setting not saved").first()).toBeVisible();
  });

  it("applies the active workspace's theme and takes it back when the save fails", async () => {
    const answer = Promise.withResolvers<void>();
    using saves = server(() => answer.promise);
    await using _screen = await openEditor();
    await pick("Theme", "Iris");
    await vi.waitFor(() => expect(getThemeSnapshot().theme).toBe("iris"));
    await vi.waitFor(() =>
      expect(saves.requests).toEqual(savedToEveryServer([{ ...PERSONAL, theme: "iris" }, WORK])),
    );

    await act(() => answer.reject(new Error("disk full")));
    await vi.waitFor(() => expect(getThemeSnapshot().theme).toBe("t3-chat"));
    await expect.element(select("Theme")).toHaveTextContent("T3 Chat");
  });

  it("takes back a theme refused at once, before its cross-fade applied it", async () => {
    using saves = server();
    using fades = watchCrossFades();
    await using _screen = await openEditor("personal", { offline: true });
    await pick("Theme", "Iris");
    await expect.element(page.getByText("Setting not saved").first()).toBeVisible();
    expect(await fades.applied()).toBeGreaterThan(0);
    expect(getThemeSnapshot().theme).toBe("t3-chat");
    expect(saves.requests).toEqual([]);
  });

  it("keeps a theme its own server saved when another server refused it", async () => {
    const office = Promise.withResolvers<void>();
    using _saves = server((environmentId) =>
      environmentId === OFFICE ? office.promise : Promise.resolve(),
    );
    using fades = watchCrossFades();
    await using _screen = await openEditor();
    await pick("Theme", "Iris");
    await vi.waitFor(() => expect(getThemeSnapshot().theme).toBe("iris"));
    await act(() => office.reject(new Error("disk full")));
    await expect.element(page.getByText("Setting saved on some environments")).toBeVisible();
    await fades.applied();
    expect(getThemeSnapshot().theme).toBe("iris");
    await expect.element(select("Theme")).toHaveTextContent("Iris");
  });

  it.each([
    { saved: "a saved theme", theme: "t3-chat" },
    { saved: "no saved theme", theme: null },
  ])("goes back past two picks that both fail, with $saved", async ({ theme }) => {
    const answers: Array<PromiseWithResolvers<void>> = [];
    using _saves = server(() => {
      const answer = Promise.withResolvers<void>();
      answers.push(answer);
      return answer.promise;
    });
    using fades = watchCrossFades();
    await using _screen = await openEditor("personal", {
      profiles: [{ ...PERSONAL, theme }, WORK],
    });
    await pick("Theme", "Iris");
    await vi.waitFor(() => expect(getThemeSnapshot().theme).toBe("iris"));
    await pick("Theme", "Ocean");
    await vi.waitFor(() => expect(getThemeSnapshot().theme).toBe("ocean"));
    // A server takes the second save only once it has answered the first.
    for (const sent of [2, 4]) {
      await vi.waitFor(() => expect(answers).toHaveLength(sent));
      await act(() => {
        for (const answer of answers.slice(sent - 2)) answer.reject(new Error("disk full"));
      });
    }
    await expect
      .element(select("Theme"))
      .toHaveTextContent(theme === null ? "Keep current theme" : "T3 Chat");
    await fades.applied();
    await vi.waitFor(() => expect(getThemeSnapshot().theme).toBe("t3-chat"));
  });

  it("leaves a theme chosen elsewhere while the failed save was in flight", async () => {
    const answer = Promise.withResolvers<void>();
    using _saves = server(() => answer.promise);
    await using _screen = await openEditor();
    await pick("Theme", "Iris");
    await vi.waitFor(() => expect(getThemeSnapshot().theme).toBe("iris"));
    await act(() => setTheme("grove"));
    await act(() => answer.reject(new Error("disk full")));
    await expect.element(select("Theme")).toHaveTextContent("T3 Chat");
    expect(getThemeSnapshot().theme).toBe("grove");
  });

  it("applies a theme the server turns out to have stored before the connection dropped", async () => {
    using _saves = server(() => Promise.reject(new Error("socket closed")));
    using fades = watchCrossFades();
    await using _screen = await openEditor();
    await pick("Theme", "Iris");
    await expect.element(page.getByText("Setting not saved").first()).toBeVisible();
    await fades.applied();
    await vi.waitFor(() => expect(getThemeSnapshot().theme).toBe("t3-chat"));

    await pushProfiles([{ ...PERSONAL, theme: "iris" }, WORK]);
    await vi.waitFor(() => expect(getThemeSnapshot().theme).toBe("iris"));
  });

  it("saves another workspace's theme without applying it", async () => {
    using saves = server();
    await using _screen = await openEditor("work");
    await pick("Theme", "Ember");
    await vi.waitFor(() =>
      expect(saves.requests).toEqual(savedToEveryServer([PERSONAL, { ...WORK, theme: "ember" }])),
    );
    await expect.element(select("Theme")).toHaveTextContent("Ember");
    expect(getThemeSnapshot().theme).toBe("t3-chat");
  });

  it("offers built-in, personal and published themes in order, once per id", async () => {
    using saves = server();
    const published = {
      id: "workshop",
      name: "Workshop",
      appearance: "dark",
      colors: { canvas: "#22171e", accent: "#a54273" },
    } as const;
    await using _screen = await openEditor("personal", {
      environmentThemes: [
        published,
        { ...published, id: "foundry", name: "Foundry" },
        { ...published, id: "hearth", name: "Published Hearth" },
      ],
    });
    await act(() => {
      installCustomTheme({ ...BUILT_IN_THEMES[0]!, id: "hearth", label: "My Hearth" });
      installCustomTheme({ ...BUILT_IN_THEMES[0]!, id: "grove-night", label: "My Grove Night" });
    });
    await userEvent.click(select("Theme"));
    await vi.waitFor(() =>
      expect(
        page
          .getByRole("option")
          .elements()
          .map((option) => option.textContent),
      ).toEqual([
        "T3 Chat",
        "Iris",
        "Ocean",
        "Grove",
        "Ember",
        "My Hearth",
        "My Grove Night",
        "Workshop",
        "Foundry",
      ]),
    );
    await userEvent.click(page.getByRole("option", { name: "Workshop", exact: true }));
    await expect.element(select("Theme")).toHaveTextContent("Workshop");
    await vi.waitFor(() =>
      expect(saves.requests).toEqual(
        savedToEveryServer([{ ...PERSONAL, theme: "workshop" }, WORK]),
      ),
    );
    await vi.waitFor(() => expect(getThemeSnapshot().theme).toBe("workshop"));

    await pick("Theme", "My Hearth");
    await expect.element(select("Theme")).toHaveTextContent("My Hearth");
    await vi.waitFor(() =>
      expect(saves.requests).toEqual([
        ...savedToEveryServer([{ ...PERSONAL, theme: "workshop" }, WORK]),
        ...savedToEveryServer([{ ...PERSONAL, theme: "hearth" }, WORK]),
      ]),
    );
    await vi.waitFor(() => expect(getThemeSnapshot().theme).toBe("hearth"));
  });

  it("shows the saved id when a server withdraws a theme while the editor is open", async () => {
    using saves = server();
    const profile = { ...PERSONAL, theme: "workshop" };
    const profiles = [profile, WORK];
    await using _screen = await openEditor("personal", {
      profiles,
      environmentThemes: [
        {
          id: "workshop",
          name: "Workshop",
          appearance: "dark",
          colors: { canvas: "#22171e", accent: "#a54273" },
        },
      ],
    });
    await expect.element(select("Theme")).toHaveTextContent("Workshop");
    await act(() => appAtomRegistry.set(configs.get(HOME)!, configOf(MACHINES[0], profiles)));
    await expect.element(select("Theme")).toHaveTextContent("workshop Not found");
    expect(saves.requests).toEqual([]);
  });

  it("keeps a missing saved theme selected and saves a replacement only when picked", async () => {
    using saves = server();
    const profile = { ...PERSONAL, theme: "retired-palette" };
    await using _screen = await openEditor("personal", { profiles: [profile, WORK] });
    expect(select("Theme").element().textContent).toBe("retired-palette Not found");
    await userEvent.click(select("Theme"));
    await expect
      .element(page.getByRole("option", { name: "retired-palette Not found", selected: true }))
      .toHaveAttribute("aria-disabled", "true");
    await userEvent.keyboard("{Escape}");
    expect(select("Theme").element().textContent).toBe("retired-palette Not found");
    expect(saves.requests).toEqual([]);

    await userEvent.click(choice("Green"));
    await vi.waitFor(() =>
      expect(saves.requests).toEqual(
        savedToEveryServer([{ ...profile, iconColor: "green" }, WORK]),
      ),
    );
    await pick("Theme", "Iris");
    await vi.waitFor(() => expect(select("Theme").element().textContent).toBe("Iris"));
    await vi.waitFor(() =>
      expect(saves.requests).toEqual([
        ...savedToEveryServer([{ ...profile, iconColor: "green" }, WORK]),
        ...savedToEveryServer([{ ...profile, iconColor: "green", theme: "iris" }, WORK]),
      ]),
    );
  });

  it("shows the server's saved value after a save whose answer was lost, without resending", async () => {
    using saves = server(() => Promise.reject(new Error("socket closed")));
    await using _screen = await openEditor();
    await rename("Home");
    await expect.element(nameField()).toHaveValue("Personal");

    await pushProfiles([{ ...PERSONAL, name: "Home" }, WORK]);
    await expect.element(nameField()).toHaveValue("Home");
    expect(saves.requests).toEqual(savedToEveryServer([{ ...PERSONAL, name: "Home" }, WORK]));
  });

  it("disables a login that runs another workspace's coordinator and names it", async () => {
    using saves = server();
    await using _screen = await openEditor();
    await userEvent.click(select("Coordinator runs on"));
    const taken = page.getByRole("option", { name: "Devbox · work Used by Work" });
    await expect.element(taken).toHaveAttribute("aria-disabled", "true");
    await expect
      .element(page.getByRole("option", { name: "Desk · biruk" }))
      .not.toHaveAttribute("aria-disabled", "true");
    await act(() => (taken.element() as HTMLElement).click());
    expect(saves.requests).toEqual([]);
  });

  it("leaves a workspace's own coordinator login enabled", async () => {
    await using _screen = await openEditor("work");
    await expect.element(select("Coordinator runs on")).toHaveTextContent("Devbox · work");
    await userEvent.click(select("Coordinator runs on"));
    await expect
      .element(page.getByRole("option", { name: "Devbox · work" }))
      .not.toHaveAttribute("aria-disabled", "true");
  });

  it("clears the coordinator when its login leaves the workspace", async () => {
    using saves = server();
    await using _screen = await openEditor("work");
    await userEvent.click(machine("Devbox · work"));
    await vi.waitFor(() =>
      expect(saves.requests).toEqual(
        savedToEveryServer([
          PERSONAL,
          { ...WORK, environmentIds: [], coordinatorEnvironmentId: null },
        ]),
      ),
    );
    await expect.element(select("Coordinator runs on")).toHaveTextContent("No coordinator");
  });

  it("keeps unreachable and unknown logins listed with their status", async () => {
    using saves = server();
    const profiles = [{ ...PERSONAL, environmentIds: [HOME, LAB, GONE] }, WORK];
    await using screen = await openEditor("personal", { profiles });
    const rows = () => screen.getByRole("listitem").elements();
    await vi.waitFor(() =>
      expect(rows().map((row) => row.textContent)).toEqual([
        "DeskbirukConnected",
        "DevboxworkConnected",
        "LabOffline",
        "Unknown machine",
      ]),
    );
    await expect.element(machine("Lab")).toBeChecked();
    await expect.element(machine("Devbox · work")).not.toBeChecked();

    await userEvent.click(machine("Desk · biruk"));
    await vi.waitFor(() =>
      expect(saves.requests).toEqual(
        savedToEveryServer([{ ...PERSONAL, environmentIds: [LAB, GONE] }, WORK]),
      ),
    );
  });

  it("opens the machine setup page from Add machine and closes", async () => {
    const onClose = vi.fn();
    await using screen = await openEditor("personal", { onClose });
    await userEvent.click(choice("Add machine"));
    await vi.waitFor(() =>
      expect(screen.router?.state.location.pathname).toBe("/settings/connections"),
    );
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("recolours the workspace icon and leaves the theme alone", async () => {
    using _saves = server();
    await using _screen = await openEditor();
    const root = document.documentElement;
    // The dark values are the design's own, so they are what the icon must compute to.
    root.classList.add("dark");
    using _dark = { [Symbol.dispose]: () => root.classList.remove("dark") };
    const theme = () => ({ style: root.getAttribute("style"), classes: root.className });
    const before = theme();
    const iconColor = () => getComputedStyle(choice("House").element().querySelector("svg")!).color;
    await vi.waitFor(() => expect(iconColor()).toBe("oklch(0.72 0.15 292)"));

    await userEvent.click(choice("Rose"));
    await vi.waitFor(() => expect(iconColor()).toBe("oklch(0.7 0.17 15)"));
    expect(theme()).toEqual(before);
  });

  it("keeps every icon colour at 3:1 or better on the light themes", async () => {
    await using screen = await openEditor();
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d", { willReadFrequently: true })!;
    const luminance = (...colors: string[]) => {
      for (const color of colors) {
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
      }
      const [r, g, b] = Array.from(context.getImageData(0, 0, 1, 1).data.slice(0, 3), (byte) => {
        const c = byte / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const probe = document.createElement("div");
    screen.container.append(probe);
    const backgroundOf = (className: string) => {
      probe.className = className;
      return getComputedStyle(probe).backgroundColor;
    };

    const failures: string[] = [];
    for (const themeId of ["light", ...BUILT_IN_THEMES.map(({ id }) => id)]) {
      await act(() => setTheme(themeId));
      // The popover, the sidebar, and a toggle's own fill over the sidebar.
      const surfaces = {
        popover: ["white", backgroundOf("bg-popover")],
        sidebar: ["white", backgroundOf("bg-background"), backgroundOf("bg-sidebar")],
      };
      for (const color of ["Violet", "Teal", "Blue", "Green", "Amber", "Rose"]) {
        const swatch = choice(color).element().querySelector("span")!;
        const ink = luminance(getComputedStyle(swatch).color);
        for (const [surface, layers] of Object.entries(surfaces)) {
          const paper = luminance(...layers);
          const ratio = (Math.max(ink, paper) + 0.05) / (Math.min(ink, paper) + 0.05);
          if (ratio < 3) failures.push(`${themeId} ${surface} ${color} ${ratio.toFixed(2)}`);
        }
      }
    }
    expect(failures).toEqual([]);
  });
});
