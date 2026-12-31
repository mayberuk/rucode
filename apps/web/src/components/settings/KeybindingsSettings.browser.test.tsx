import "~/index.css";

import { RegistryProvider } from "@effect/atom-react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import * as atomCommands from "../../state/use-atom-command";

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: ((environments: ReadonlyArray<{ environmentId: string }>) =>
    new Set(environments.map(({ environmentId }) => environmentId))) as never,
  readEnvironmentScope: () => true,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: vi.fn(() => vi.fn()) as never,
}));
const settingsScope = vi.hoisted(() => ({ kind: "environment" }));
vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => {
    const environment = {
      environmentId: "env",
      label: "Build workstation",
      serverConfig: {
        keybindings: compileResolvedKeybindingsConfig([
          { command: "composer.sendBackground", key: "mod+alt+enter", when: "false" },
        ]),
        keybindingsConfigPath: null,
        availableEditors: [],
      },
    };
    return {
      scope: { kind: settingsScope.kind, members: [] },
      environment,
      environments: [environment],
      connectedEnvironments: [environment],
      targets: [],
      target: null,
    };
  }) as never,
}));
// Mounting every default row takes seconds on a loaded CI runner and timed these tests out.
const shownCommands = new Set([
  "sidebar.toggle",
  "composer.sendBackground",
  "chat.citeSelection",
  "composer.dictation",
  "terminal.toggle",
  "thread.nextWaiting",
]);
vi.mock(import("./KeybindingsSettings.logic"), async (original) => {
  const logic = await original();
  return {
    ...logic,
    buildKeybindingRows: (...args) =>
      logic.buildKeybindingRows(...args).filter((row) => shownCommands.has(row.command)),
  };
});
import { KeybindingsSettingsPanel } from "./KeybindingsSettings";

it("unassigns a default shortcut and restores its condition when one is assigned again", async () => {
  const mutate = vi.fn(async () => ({ _tag: "Success", value: [] }));
  await vi.mocked(atomCommands.useAtomCommand).withImplementation(
    () => mutate as never,
    async () => {
      await using screen = await render(<KeybindingsSettingsPanel />);

      await screen.getByRole("button", { name: "Actions for Sidebar: Toggle" }).click();
      await screen.getByRole("menuitem", { name: "Unassign" }).click();
      expect(mutate).toHaveBeenLastCalledWith({
        environmentId: "env",
        input: {
          command: "sidebar.toggle",
          key: "mod+b",
          when: "false",
          replace: { command: "sidebar.toggle", key: "mod+b" },
        },
      });

      const unassigned = screen.getByRole("button", {
        name: "Edit shortcut for Composer: Start in Background: Unassigned",
      });
      const save = screen.getByRole("button", { name: "Save" });
      await unassigned.click();
      await userEvent.keyboard("{Control>}{Alt>}j{/Alt}{/Control}");
      await expect.element(save).toBeVisible();
      await userEvent.keyboard("{Escape}");
      await expect.element(save).not.toBeInTheDocument();

      await unassigned.click();
      await userEvent.keyboard("{Control>}{Alt>}j{/Alt}{/Control}");
      await save.click();
      expect(mutate).toHaveBeenLastCalledWith({
        environmentId: "env",
        input: expect.objectContaining({
          command: "composer.sendBackground",
          when: "composerFocus && draftThreadRoute",
          replace: { command: "composer.sendBackground", key: "mod+alt+enter", when: "false" },
        }),
      });
    },
  );
});

it.each([
  { platform: "Linux x86_64", prefix: ["Ctrl", "Space"] },
  { platform: "MacIntel", prefix: ["⌃", "Space"] },
])("draws the prefix sequence as keycaps on $platform", async ({ platform, prefix }) => {
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
  await using screen = await render(<KeybindingsSettingsPanel />);

  const pill = screen.getByRole("button", { name: /^Edit shortcut for Thread: Next Waiting:/ });
  await expect.element(pill).toBeVisible();
  const caps = Array.from(
    pill.element().querySelectorAll("kbd:not(:has(kbd))"),
    (cap) => cap.textContent,
  );
  expect(caps).toEqual([...prefix, "A"]);
});

it("keeps environment-wide keybindings read-only while a project is selected", async () => {
  settingsScope.kind = "project";
  try {
    await using screen = await render(<KeybindingsSettingsPanel />);

    await expect.element(screen.getByRole("button", { name: "Add keybinding" })).toBeDisabled();
    await expect
      .element(screen.getByText("Environment-wide setting. Select All projects to change it."))
      .toBeVisible();
  } finally {
    settingsScope.kind = "environment";
  }
});

it("finds a command with no shortcut in search and assigns one", async () => {
  const mutate = vi.fn(async () => ({ _tag: "Success", value: [] }));
  await vi.mocked(atomCommands.useAtomCommand).withImplementation(
    () => mutate as never,
    async () => {
      await using screen = await render(<KeybindingsSettingsPanel />);

      await userEvent.type(screen.getByRole("searchbox", { name: "Search keybindings" }), "cite");
      await screen
        .getByRole("button", { name: "Edit shortcut for Chat: Cite Selection: Unassigned" })
        .click();
      await userEvent.keyboard("{Control>}{Alt>}j{/Alt}{/Control}");
      await screen.getByRole("button", { name: "Save" }).click();
      expect(mutate).toHaveBeenLastCalledWith({
        environmentId: "env",
        input: { command: "chat.citeSelection", key: expect.any(String) },
      });
    },
  );
});

it.each([
  { platform: "MacIntel", keys: "{AltLeft}", saved: "left-alt" },
  { platform: "MacIntel", keys: "{ShiftRight}", saved: "right-shift" },
  { platform: "Linux x86_64", keys: "{ControlLeft}", saved: "left-ctrl" },
  { platform: "Linux x86_64", keys: "{F8}", saved: "f8" },
  { platform: "Linux x86_64", keys: "{Shift>}{F8}{/Shift}", saved: "shift+f8" },
  { platform: "Linux x86_64", keys: "a", refused: "A" },
  { platform: "Linux x86_64", keys: "{ArrowUp}", refused: "Up" },
  { platform: "Linux x86_64", keys: "{AltRight}", refused: "Alt" },
])("on $platform pressing $keys alone for dictation is saved or refused", async (example) => {
  const { platform, keys, saved, refused } = example;
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
  const mutate = vi.fn(async () => ({ _tag: "Success", value: [] }));
  await vi.mocked(atomCommands.useAtomCommand).withImplementation(
    () => mutate as never,
    async () => {
      await using screen = await render(<KeybindingsSettingsPanel />);
      const save = screen.getByRole("button", { name: "Save" });
      await screen.getByRole("button", { name: /^Edit shortcut for .*Dictation/ }).click();
      await userEvent.keyboard(keys);
      if (refused) {
        await expect
          .element(screen.getByRole("alert"))
          .toHaveTextContent(
            `${refused} can’t be a shortcut on its own. Combine it with another key, or use one like F8 or Right Ctrl.`,
          );
        await expect.element(save).not.toBeInTheDocument();
        await userEvent.keyboard("{F8}");
        await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
      }
      await save.click();
      expect(mutate).toHaveBeenLastCalledWith({
        environmentId: "env",
        input: expect.objectContaining({ command: "composer.dictation", key: saved ?? "f8" }),
      });
    },
  );
});

it("does not record a modifier released after the field lost focus", async () => {
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  await using screen = await render(<KeybindingsSettingsPanel />);
  const edit = screen.getByRole("button", { name: /^Edit shortcut for .*Dictation/ });
  await edit.click();
  await userEvent.keyboard("{ShiftRight>}");
  (document.activeElement as HTMLElement).blur();
  await edit.click();
  await userEvent.keyboard("{/ShiftRight}");
  await expect.element(screen.getByRole("button", { name: "Save" })).not.toBeInTheDocument();
});

it("re-enables Save when a When editor closes on an expression it could not parse", async () => {
  await using screen = await render(
    <RegistryProvider>
      <KeybindingsSettingsPanel />
    </RegistryProvider>,
  );
  const whenTrigger = screen.getByRole("button", { name: "Edit when clause for Terminal: Toggle" });
  const expression = screen.getByRole("textbox", { name: "When expression" });

  await whenTrigger.click();
  await userEvent.type(expression, "terminalFocus");
  await userEvent.type(expression, " &&");
  await expect.element(screen.getByRole("button", { name: "Save" })).toBeDisabled();

  await userEvent.keyboard("{Escape}");
  await whenTrigger.click();

  await expect.element(expression).toHaveValue("terminalFocus");
  await expect.element(screen.getByRole("button", { name: "Save" })).toBeEnabled();
});

it("adds a condition row that changes nothing until a variable is picked", async () => {
  await using screen = await render(
    <RegistryProvider>
      <KeybindingsSettingsPanel />
    </RegistryProvider>,
  );
  const expression = screen.getByRole("textbox", { name: "When expression" });

  await screen.getByRole("button", { name: "Edit when clause for Terminal: Toggle" }).click();
  await userEvent.type(expression, "!terminalFocus");
  await screen.getByRole("button", { name: "Condition" }).first().click();

  await expect.element(expression).toHaveValue("!terminalFocus");
  await expect.element(screen.getByRole("button", { name: "Negate condition" })).toBeVisible();

  await screen.getByRole("combobox").last().click();
  await screen.getByRole("option", { name: "terminalOpen" }).click();

  await expect.element(expression).toHaveValue("!terminalFocus && terminalOpen");
});
