import "~/index.css";

import { secondTick } from "@t3tools/client-runtime/clock";
import { RunId, type ThreadPullRequestLink } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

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

function row(thread: ReturnType<typeof makeThreadFixture>) {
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
          snoozeWakeLabelText={null}
          wokeAt={null}
          isActive={false}
          isRouteThread={false}
          readOpensPullRequestsInRightPanel={() => false}
          jumpLabel={null}
          environmentLabel={null}
          environmentMachine="server"
          project={null}
          projectDisplayName={null}
          providerEntryByInstanceId={new Map()}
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
