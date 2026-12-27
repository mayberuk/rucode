import "~/index.css";

import { derivePhysicalProjectKeyFromPath } from "@t3tools/client-runtime/state/project-grouping";
import {
  AccountPoolError,
  AccountPoolKey,
  DEFAULT_KEEP,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ServerSettingsError,
  WS_METHODS,
  type AccountPoolSnapshot,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { emptyPoolBook } from "@t3tools/shared/accountPoolBook";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page } from "vite-plus/test/browser";

import {
  addSecondEnvironment,
  answerRpc,
  dropConnection,
  ENVIRONMENT_ID,
  installFakeDriver,
  installFakeEnvironment,
  PROJECT_ID,
} from "../../../test/fakeEnvironment";
await installFakeDriver();
const { openApp } = await import("../../../test/openApp");
const { appAtomRegistry } = await import("~/rpc/atomRegistry");
const { accountPools } = await import("~/state/accountPools");

const machine = ENVIRONMENT_ID;
const project = PROJECT_ID;
const claude = AccountPoolKey.make("o8rq");
const nextClaude = AccountPoolKey.make("9s5j");
const codex = AccountPoolKey.make("f2bm");
const longName = "ClaudeTeamWithOneLongUnbrokenName";
const stamp = { at: 1, by: machine };
const makePool = (id: AccountPoolKey, provider: "claudeAgent" | "codex", name: string) => ({
  id,
  provider,
  existence: { removed: false, replacedBy: null, stamp },
  settings: { name, owner: "personal", keep: DEFAULT_KEEP, switchAutomatically: true, stamp },
});
const ready = {
  state: "ready",
  conversion: null,
  book: {
    ...emptyPoolBook(),
    machineDefaults: [{ environmentId: machine, provider: "codex", poolId: codex, stamp }],
    pools: [
      makePool(claude, "claudeAgent", "Personal Claude"),
      makePool(nextClaude, "claudeAgent", longName),
      makePool(codex, "codex", "Codex team"),
    ],
  },
} as const;

const projectPath = `/settings/projects?${new URLSearchParams({
  project: derivePhysicalProjectKeyFromPath(machine, "/workspace/render"),
})}`;
const projectOverride = (accountPools: {
  claudeAgent?: AccountPoolKey;
  codex: AccountPoolKey;
}) => ({
  [project]: { accountPools, defaultRuntimeMode: "approval-required" as const },
});
const confirmed = {
  ...DEFAULT_SERVER_SETTINGS,
  projectSettingsOverrides: projectOverride({ claudeAgent: claude, codex }),
};
const start = () =>
  installFakeEnvironment([], {
    settings: { projectSettingsOverrides: confirmed.projectSettingsOverrides },
  });
const snapshot = (value: AccountPoolSnapshot) => Stream.concat(Stream.make(value), Stream.never);
const pools = (value: AccountPoolSnapshot = ready) =>
  answerRpc(WS_METHODS.accountsPoolsSubscribe, (input) => {
    expect(input).toEqual({});
    return snapshot(value);
  });
const choose = async (provider: string, name: string) => {
  await page.getByRole("combobox", { name: provider }).click();
  await page.getByRole("option", { name, exact: true }).click();
};

it("saves just this project's provider override and removes it through Same as machine", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(390, 844);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const devTools = cdp();
  await devTools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  await using _touch = {
    [Symbol.asyncDispose]: async () => {
      await devTools.send("Emulation.setTouchEmulationEnabled", { enabled: false });
    },
  };
  const tap = async (element: Element) => {
    element.scrollIntoView({ block: "center", behavior: "instant" });
    const rect = element.getBoundingClientRect();
    const frame = window.frameElement?.getBoundingClientRect();
    const point = {
      x:
        (frame?.left ?? 0) +
        (rect.left + rect.width / 2) * ((frame?.width ?? window.innerWidth) / window.innerWidth),
      y:
        (frame?.top ?? 0) +
        (rect.top + rect.height / 2) * ((frame?.height ?? window.innerHeight) / window.innerHeight),
    };
    await devTools.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
    await devTools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  };
  using _environment = start();
  using _pools = pools();
  const expected = [
    { projectSettingsOverrides: projectOverride({ claudeAgent: nextClaude, codex }) },
    { projectSettingsOverrides: projectOverride({ codex }) },
  ];
  let settings: ServerSettings = confirmed;
  const writes: ServerSettingsPatch[] = [];
  using _save = answerRpc(
    WS_METHODS.serverUpdateSettings,
    ({ patch }: { patch: ServerSettingsPatch }) =>
      Effect.sync(() => {
        expect(patch).toEqual(expected[writes.length]);
        writes.push(patch);
        settings = applyServerSettingsPatch(settings, patch);
        return settings;
      }),
  );
  await using app = await openApp(projectPath);
  const claudePool = app.getByRole("combobox", { name: "Claude pool" });
  await expect.element(claudePool).toBeEnabled();
  expect([window.innerWidth, window.innerHeight, navigator.maxTouchPoints]).toEqual([390, 844, 1]);
  await tap(claudePool.element());
  const option = page.getByRole("option", { name: longName, exact: true });
  await expect.element(option).toBeVisible();
  await tap(option.element());
  await expect
    .element(app.getByRole("combobox", { name: "Claude pool" }))
    .toHaveTextContent(longName);
  const select = app.getByRole("combobox", { name: "Claude pool" }).element();
  expect(select.scrollWidth).toBeLessThanOrEqual(select.clientWidth + 1);
  await tap(claudePool.element());
  const inherit = page.getByRole("option", { name: "Same as machine", exact: true });
  await expect.element(inherit).toBeVisible();
  await tap(inherit.element());
  await expect
    .element(app.getByRole("combobox", { name: "Claude pool" }))
    .toHaveTextContent("Same as machine");
  await expect
    .element(app.getByRole("combobox", { name: "Codex pool" }))
    .toHaveTextContent("Codex team");
  expect(writes).toEqual(expected);
});

it("describes both pool rows the same way, with or without a pool of their own", async () => {
  using _environment = installFakeEnvironment([], {
    settings: {
      projectSettingsOverrides: { [project]: { accountPools: { claudeAgent: claude } } },
    },
  });
  using _pools = pools();
  await using app = await openApp(projectPath);
  await expect
    .element(app.getByRole("combobox", { name: "Codex pool" }))
    .toHaveTextContent("Same as machine");
  await expect
    .poll(
      () => app.getByText("The accounts new threads in this project can use.").elements().length,
    )
    .toBe(2);
});

it.each(["refused", "unanswered", "dropped"])(
  "keeps the confirmed selection when a save is %s",
  async (outcome) => {
    using _environment = start();
    using _pools = pools();
    const expected = {
      projectSettingsOverrides: projectOverride({ claudeAgent: nextClaude, codex }),
    };
    using _save = answerRpc(
      WS_METHODS.serverUpdateSettings,
      ({ patch }: { patch: ServerSettingsPatch }) => {
        expect(patch).toEqual(expected);
        if (outcome === "refused") {
          return Effect.fail(
            new ServerSettingsError({ settingsPath: "settings.json", operation: "write-file" }),
          );
        }
        if (outcome === "unanswered") return Effect.die(new Error("Reply lost"));
        return Effect.succeed({ ...confirmed, defaultRuntimeMode: "auto" as const });
      },
    );
    await using app = await openApp(projectPath);
    await choose("Claude pool", longName);
    await expect
      .element(app.getByText("The change may not have been saved.", { exact: true }))
      .toBeVisible();
    await expect
      .element(app.getByRole("combobox", { name: "Claude pool" }))
      .toHaveTextContent("Personal Claude");
  },
);

it("settles a loading value into an error with Retry, then shows the confirmed pool", async () => {
  using _environment = start();
  const failure = Deferred.makeUnsafe<AccountPoolSnapshot, AccountPoolError>();
  let reads = 0;
  using _pools = answerRpc(WS_METHODS.accountsPoolsSubscribe, (input) => {
    expect(input).toEqual({});
    reads++;
    return reads === 1 ? Stream.fromEffect(Deferred.await(failure)) : snapshot(ready);
  });
  await using app = await openApp(projectPath);
  await expect
    .element(app.getByRole("combobox", { name: "Claude pool" }))
    .toHaveTextContent("Loading accounts…");
  Deferred.doneUnsafe(
    failure,
    Effect.fail(
      new AccountPoolError({ reason: "bookReadOnly", message: "Could not read the test book." }),
    ),
  );
  await expect
    .element(app.getByRole("combobox", { name: "Claude pool" }))
    .toHaveTextContent("Could not load accounts.");
  await app.getByRole("button", { name: "Retry", exact: true }).first().click();
  await expect
    .element(app.getByRole("combobox", { name: "Claude pool" }))
    .toHaveTextContent("Personal Claude");
  expect(reads).toBe(2);
});

it("offers no pool that only another machine's read-only copy has", async () => {
  using _environment = start();
  using _pools = pools();
  await using app = await openApp(projectPath);
  const other = EnvironmentId.make("environment-work");
  await using _second = await addSecondEnvironment([], {
    environmentId: other,
    label: "Work laptop",
    answers: {
      [WS_METHODS.accountsPoolsSubscribe]: () =>
        snapshot({
          ...ready,
          state: "readOnly",
          book: {
            ...emptyPoolBook(),
            pools: [makePool(AccountPoolKey.make("w4tc"), "claudeAgent", "Work team")],
          },
        }),
    },
  });
  await vi.waitUntil(() =>
    appAtomRegistry
      .get(accountPools.fleetAtom)
      .knownBook?.pools.some(({ settings }) => settings.name === "Work team"),
  );
  await app.getByRole("combobox", { name: "Claude pool" }).click();
  await expect.element(page.getByRole("option", { name: longName, exact: true })).toBeVisible();
  await expect.element(page.getByRole("option", { name: "Work team" })).not.toBeInTheDocument();
});

it("links an empty pool list to Accounts", async () => {
  using _environment = start();
  using _pools = pools({ ...ready, book: emptyPoolBook() });
  await using app = await openApp(projectPath);
  const row = app
    .getByRole("heading", { name: "Claude pool", exact: true })
    .element()
    .closest("[data-slot=settings-row]");
  expect(row?.querySelector("a")?.getAttribute("href")).toBe("/settings/accounts");
  await expect.element(app.getByRole("combobox", { name: "Claude pool" })).toBeDisabled();
});

it.each(["olderVersion", "undone"] as const)(
  "offers no pool controls or Retry for a machine that is %s",
  async (kind) => {
    using _environment = start();
    using _pools = answerRpc(WS_METHODS.accountsPoolsSubscribe, () =>
      kind === "undone"
        ? snapshot({ ...ready, state: "undone" })
        : Stream.die(new Error(`Unknown request tag: ${WS_METHODS.accountsPoolsSubscribe}`)),
    );
    await using app = await openApp(projectPath);
    await vi.waitUntil(() =>
      appAtomRegistry
        .get(accountPools.fleetAtom)
        .machines.some(({ snapshot }) =>
          typeof snapshot === "string" ? snapshot === kind : snapshot.state === kind,
        ),
    );
    await expect.element(app.getByText("New threads", { exact: true }).first()).toBeVisible();
    await expect
      .element(app.getByRole("combobox", { name: "Claude pool" }))
      .not.toBeInTheDocument();
    await expect.element(app.getByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  },
);

it("keeps the last known pool with both controls disabled offline", async () => {
  using _environment = installFakeEnvironment([], {
    settings: {
      projectSettingsOverrides: { [project]: { accountPools: { claudeAgent: claude } } },
    },
  });
  using _pools = pools();
  await using app = await openApp(projectPath);
  await expect
    .element(app.getByRole("combobox", { name: "Claude pool" }))
    .toHaveTextContent("Personal Claude");
  await expect
    .element(app.getByRole("combobox", { name: "Codex pool" }))
    .toHaveTextContent("Same as machine");
  using _offline = await dropConnection();
  await expect.element(app.getByText("Personal Claude", { exact: true })).toBeVisible();
  await expect
    .element(app.getByRole("combobox", { name: "Claude pool", includeHidden: true }))
    .toBeDisabled();
  const selects = [
    ...document.querySelectorAll<HTMLButtonElement>('[role="combobox"][aria-label$=" pool"]'),
  ];
  expect(
    selects.map((select) => ({ text: select.textContent, disabled: select.disabled })),
  ).toEqual([
    { text: "Personal Claude", disabled: true },
    { text: "Codex team", disabled: true },
  ]);
  app.router.history.push("/settings/general");
  const claudePool = app.getByRole("combobox", { name: "Claude pool", includeHidden: true });
  await expect.element(claudePool).not.toBeInTheDocument();
  app.router.history.push(projectPath);
  await expect.element(claudePool).toHaveTextContent("Personal Claude");
  await expect.element(claudePool).toBeDisabled();
});
