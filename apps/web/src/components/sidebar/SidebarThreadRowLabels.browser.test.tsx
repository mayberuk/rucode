import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import { minuteTick, secondTick } from "@t3tools/client-runtime/clock";
import { AccountKey } from "@t3tools/contracts/accounts";
import { EnvironmentId, RunId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { syncPoolBooks } from "@t3tools/client-runtime/state/accountPools";
import { emptyPoolBook } from "@t3tools/shared/accountPoolBook";
import * as DateTime from "effect/DateTime";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";

import { accountPools } from "../../state/accountPools";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { makeThreadFixture } from "../../test-fixtures";
import { act, fakeTimers, render } from "../../../test/render";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { DEFAULT_SIDEBAR_ROW_LAYOUT } from "./sidebarRowLayout";
import { SidebarThreadRow } from "./SidebarThreadRow";

const at = (minute: number) => `2026-12-22T10:${String(minute).padStart(2, "0")}:00.000Z`;
const NOW = new Date(at(30));

const watched = (startedAt: string): ThreadPullRequestLink => ({
  host: "github.com",
  repository: "acme/app",
  number: 7,
  url: "https://github.com/acme/app/pull/7",
  source: "created",
  linkedAt: at(0),
  snapshot: null,
  stack: null,
  watch: {
    startedAt,
    headSha: null,
    failedChecks: [],
    passed: false,
    passedChecks: [],
    remarksThrough: startedAt,
    remarkIds: [],
    conflicting: false,
    checksPending: true,
    wakes: 0,
  },
});

const run = (completedAt: string | null) => ({
  runId: RunId.make("run-1"),
  status: completedAt === null ? ("running" as const) : ("completed" as const),
  requestedAt: at(1),
  startedAt: at(1),
  completedAt,
  assistantMessageId: null,
});

const noop = () => {};

function row(
  thread: ReturnType<typeof makeThreadFixture>,
  providers: ReturnType<typeof deriveProviderInstanceEntries> = [],
) {
  return (
    <SharedTooltipProvider>
      <ul className="w-72">
        <SidebarThreadRow
          preview
          thread={thread}
          variant="card"
          layout={DEFAULT_SIDEBAR_ROW_LAYOUT}
          variantAction="settle"
          settlementSupported
          snoozeSupported
          pinningSupported
          multiplePullRequestsSupported
          isPinned={false}
          dropVerb={null}
          dragOverPinned={false}
          sweepAction={null}
          snoozedUntil={null}
          wokeAt={null}
          isActive={false}
          isRouteThread={false}
          readOpensPullRequestsInRightPanel={() => false}
          jumpLabel={null}
          environmentLabel={null}
          environmentMachine="server"
          project={null}
          projectDisplayName={null}
          providerEntryByInstanceId={new Map(providers.map((entry) => [entry.instanceId, entry]))}
          timestampFormat="24-hour"
          onThreadClick={noop}
          onThreadActivate={noop}
          onStartRename={noop}
          onRenameTitleChange={noop}
          onCommitRename={noop}
          onCancelRename={noop}
          isRenaming={false}
          renamingTitle=""
          onContextMenu={noop}
          onSettle={noop}
          onActionSweepStart={noop}
          onUnsettle={noop}
          onSnooze={noop}
          onUnsnooze={noop}
          onUnpin={noop}
          onAcknowledgeWoke={noop}
        />
      </ul>
    </SharedTooltipProvider>
  );
}

const labels = (container: HTMLElement) =>
  Array.from(container.querySelectorAll("[data-watcher-label]"), (node) => node.textContent);
const ciDuringRun = makeThreadFixture({
  title: "Fix login",
  pullRequests: [watched(at(16))],
  latestRun: run(null),
});

describe("SidebarThreadRow watcher label", () => {
  const waitingOnShell = makeThreadFixture({
    pendingBackgroundTasks: [{ taskId: "task-1", kind: "command", awaited: true }],
    latestRun: run(at(27)),
  });

  it("adds one clock listener for a labelled row", async () => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(NOW.getTime());
    using subscribe = vi.spyOn(secondTick, "subscribe");
    await using screen = await render(row(waitingOnShell));
    expect(labels(screen.container)).toEqual(["shell · 3m"]);
    expect(subscribe).toHaveBeenCalledTimes(1);
  });

  it("shows the kind alone for a watch that starts after now", async () => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(NOW.getTime());
    await using screen = await render(
      row(makeThreadFixture({ pullRequests: [watched(at(31))], latestRun: run(null) })),
    );
    expect(labels(screen.container)).toEqual(["CI"]);
  });

  it("appears once the thread's data calls for it", async () => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(NOW.getTime());
    await using screen = await render(row(makeThreadFixture({ latestRun: run(at(27)) })));
    expect(labels(screen.container)).toEqual([]);

    await screen.rerender(row(ciDuringRun));
    expect(labels(screen.container)).toEqual(["CI · 14m"]);
  });

  it("keeps counting from the last data while the connection is failing", async () => {
    using _timers = fakeTimers();
    vi.setSystemTime(NOW);
    await using screen = await render(row({ ...ciDuringRun, connectionPhase: "error" }));
    expect(labels(screen.container)).toEqual(["CI · 14m"]);

    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(labels(screen.container)).toEqual(["CI · 15m"]);
  });
});

const waitKey = AccountKey.make("spare-key");
const stamp = { at: 0, by: EnvironmentId.make("sidebar-machine") };
const waitBook = {
  ...emptyPoolBook(),
  accounts: [
    {
      key: waitKey,
      provider: "claudeAgent",
      kind: "plan",
      owner: "personal",
      existence: { removed: false, stamp },
      settings: { name: "Spare Claude", icon: "house", color: "#135790", stamp },
    },
  ],
} as const;

it("uses the status slot for the waiting account and reset, then clears it on resume", async () => {
  const atLocal = (hour: number, minute: number) => new Date(2026, 11, 22, hour, minute);
  using _minute = vi
    .spyOn(minuteTick, "getSnapshot")
    .mockReturnValue(atLocal(10, 30).toISOString().slice(0, 16));
  const sync = syncPoolBooks([
    { environmentId: stamp.by, snapshot: { state: "ready", book: waitBook, conversion: null } },
  ]);
  const registry = AtomRegistry.make({
    initialValues: [[accountPools.fleetAtom, sync, { skipInitialRun: true }]],
  });
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const withPools = (thread: ReturnType<typeof makeThreadFixture>) => (
    <RegistryContext.Provider value={registry}>{row(thread)}</RegistryContext.Provider>
  );
  const waiting = makeThreadFixture({
    title: "Retry the export",
    accountWait: {
      reason: "pinnedLimit",
      accountKey: waitKey,
      until: DateTime.makeUnsafe(atLocal(11, 15)),
      canSpendKept: false,
    },
  });
  await using screen = await render(withPools(waiting));
  const label = /^Until 11:15/;
  await expect.element(screen.getByText(label)).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Retry the export, Waiting", exact: true }))
    .toHaveAccessibleDescription(
      /^Spare Claude is at its limit\. Sends when Spare Claude is back, 11:15/,
    );

  await screen.rerender(
    withPools({
      ...waiting,
      accountWait: { ...waiting.accountWait!, until: DateTime.makeUnsafe(atLocal(10, 15)) },
    }),
  );
  await expect.element(screen.getByText("Waits for usage", { exact: true })).toBeVisible();
  await screen.rerender(
    withPools({
      ...waiting,
      accountWait: { reason: "signedOut", accountKey: null, until: null, canSpendKept: false },
    }),
  );
  await expect.element(screen.getByText("Sign-in needed", { exact: true })).toBeVisible();

  await screen.rerender(
    withPools(makeThreadFixture({ title: waiting.title, latestRun: run(null) })),
  );
  await expect.element(screen.getByText("Sign-in needed")).not.toBeInTheDocument();
});

it("shows an account's letter badge only while the thread has an account", async () => {
  const providers = deriveProviderInstanceEntries(
    ["Quiet", "Zebra"].map((name) => ({
      instanceId: ProviderInstanceId.make(name.toLowerCase()),
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: name,
      enabled: true,
      installed: true,
      version: null,
      status: "ready" as const,
      auth: { status: "authenticated" as const },
      checkedAt: at(0),
      models: [],
      slashCommands: [],
      skills: [],
    })),
  );
  const thread = makeThreadFixture({
    title: "Tidy up",
    modelSelection: { instanceId: providers[1]!.instanceId, model: "sonnet" },
  });
  await using screen = await render(row(thread, providers));
  await expect.element(screen.getByText("ZE", { exact: true })).toBeInTheDocument();
  await screen.rerender(
    row(
      {
        ...thread,
        accountWait: { reason: "emptyPool", accountKey: null, until: null, canSpendKept: false },
      },
      providers,
    ),
  );
  await expect.element(screen.getByText("ZE", { exact: true })).not.toBeInTheDocument();
});
