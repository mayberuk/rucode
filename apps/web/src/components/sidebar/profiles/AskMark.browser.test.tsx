import "~/index.css";

import type { ThreadAsk } from "@t3tools/client-runtime/state/sidebar-profiles/attention";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import type { ComponentProps } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { makeThreadFixture } from "../../../test-fixtures";
import { render } from "../../../../test/render";
import { SharedTooltipProvider } from "../../ui/shared-tooltip";
import { DEFAULT_SIDEBAR_ROW_LAYOUT, resolveSidebarRowLayout } from "../sidebarRowLayout";
import { SidebarThreadRow } from "../SidebarThreadRow";
import { AskMark } from "./AskMark";

const ask = (overrides: Partial<ThreadAsk>): ThreadAsk => ({
  kind: "question",
  text: "2 or 4 cores per job?",
  more: 0,
  askedAt: "2026-12-22T10:05:00.000Z",
  ...overrides,
});

const noop = () => {};

const task = { taskId: "task-1", awaited: true } as const;

const watchedPullRequest: ThreadPullRequestLink = {
  host: "github.com",
  repository: "acme/app",
  number: 7,
  url: "https://github.com/acme/app/pull/7",
  source: "created",
  linkedAt: "2026-12-22T10:00:00.000Z",
  snapshot: null,
  stack: null,
  watch: {
    startedAt: "2027-01-01T00:00:00.000Z",
    headSha: null,
    failedChecks: [],
    passed: false,
    passedChecks: [],
    remarksThrough: "2026-12-22T10:00:00.000Z",
    remarkIds: [],
    conflicting: false,
    checksPending: true,
    wakes: 0,
  },
};

function Row(props: Partial<ComponentProps<typeof SidebarThreadRow>>) {
  return (
    <SharedTooltipProvider>
      <ul className="w-72">
        <SidebarThreadRow
          preview
          thread={makeThreadFixture({
            title: "Fix login",
            pendingBackgroundTasks: [{ taskId: "task-1", kind: "command", awaited: true }],
          })}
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
          projectDisplayName="acme"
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
          {...props}
        />
      </ul>
    </SharedTooltipProvider>
  );
}

const card = (container: HTMLElement) =>
  container.querySelector<HTMLElement>('[data-testid="sidebar-row-card"]')!;
const cardHeight = (container: HTMLElement) =>
  card(container).firstElementChild!.getBoundingClientRect().height;
const describedText = (container: HTMLElement) =>
  card(container)
    .getAttribute("aria-describedby")!
    .split(" ")
    .map((id) => document.getElementById(id)!.textContent);
describe("AskMark", () => {
  it.each([
    ["question", 0, "Has a question"],
    ["question", 2, "3 questions"],
    ["possible-question", 0, "May have a question"],
    ["approval", 0, "Needs approval"],
    ["action", 1, "2 actions waiting on you"],
    ["failed", 0, "Run failed"],
  ] as const)(
    "says a %s with %i more as %s, and no words of the ask",
    async (kind, more, words) => {
      await using screen = await render(<AskMark ask={ask({ kind, more })} />);
      await expect.element(screen.getByRole("img", { name: words })).toBeVisible();
      expect(screen.container.textContent).toBe("");
    },
  );

  it("draws an approval unlike a question", async () => {
    await using screen = await render(
      <>
        <AskMark ask={ask({})} />
        <AskMark ask={ask({ kind: "approval" })} />
      </>,
    );
    const [question, approval] = Array.from(screen.container.querySelectorAll("svg"));
    expect(approval!.innerHTML).not.toBe(question!.innerHTML);
    expect(getComputedStyle(approval!).color).not.toBe(getComputedStyle(question!).color);
  });
});

describe("a waiting row", () => {
  it.each([
    ["the default layout", {}],
    ["the title on the bottom line", { middle: [], bottom: ["title"] }],
  ])("adds no line under %s", async (_name, stored) => {
    const layout = resolveSidebarRowLayout(stored);
    await using screen = await render(<Row layout={layout} />);
    const height = cardHeight(screen.container);

    await screen.rerender(<Row layout={layout} askMark={<AskMark ask={ask({})} />} />);
    expect(cardHeight(screen.container)).toBe(height);
    expect(screen.container.textContent).not.toContain("2 or 4 cores");
    const mark = screen.getByRole("img", { name: "Has a question" }).element();
    const title = screen.getByText("Fix login").element();
    expect(mark.getBoundingClientRect().left).toBeGreaterThanOrEqual(
      title.getBoundingClientRect().right,
    );
  });

  it("opens at its question on a click and on Enter", async () => {
    const onOpenQuestion = vi.fn();
    const onThreadClick = vi.fn();
    const onThreadActivate = vi.fn();
    await using screen = await render(
      <Row
        onOpenQuestion={onOpenQuestion}
        onThreadClick={onThreadClick}
        onThreadActivate={onThreadActivate}
        askMark={<AskMark ask={ask({})} />}
      />,
    );

    await userEvent.click(screen.getByRole("img", { name: "Has a question" }));
    expect(onThreadClick.mock.calls[0]![2]).toBe(onOpenQuestion);

    card(screen.container).focus();
    await userEvent.keyboard("{Enter}");
    expect(onThreadActivate.mock.calls[0]![1]).toBe(onOpenQuestion);
  });

  it("opens its menu from the keyboard and on a held finger", async () => {
    const onContextMenu = vi.fn();
    const onThreadClick = vi.fn();
    await using screen = await render(
      <Row onContextMenu={onContextMenu} onThreadClick={onThreadClick} />,
    );

    card(screen.container).focus();
    await userEvent.keyboard("{Shift>}{F10}{/Shift}");
    expect(onContextMenu).toHaveBeenCalledTimes(1);
    expect(onContextMenu.mock.calls[0]![2]).toBe("keyboard");

    card(screen.container).dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        pointerType: "touch",
        isPrimary: true,
        button: 0,
        clientX: 20,
        clientY: 30,
      }),
    );
    await vi.waitFor(() => expect(onContextMenu).toHaveBeenCalledTimes(2));
    expect(onContextMenu.mock.calls[1]![1]).toEqual({ x: 20, y: 30 });
    card(screen.container).dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    expect(onThreadClick).not.toHaveBeenCalled();
  });

  it.each([
    ["shell", { pendingBackgroundTasks: [{ ...task, kind: "command" as const }] }],
    ["watch", { pendingBackgroundTasks: [{ ...task, kind: "monitor" as const }] }],
    ["CI", { pullRequests: [watchedPullRequest] }],
  ])("draws a pill in place of the row's own %s label", async (kind, watched) => {
    const thread = makeThreadFixture({ title: "Fix login", ...watched });
    const label = () => screen.container.querySelector("[data-watcher-label]");
    // A label gains a duration once its start has passed, so the clock stays before the watch.
    using clock = new DisposableStack();
    vi.setSystemTime(watchedPullRequest.linkedAt);
    clock.defer(() => vi.useRealTimers());
    await using screen = await render(<Row thread={thread} />);
    expect(label()!.textContent).toBe(kind);

    await screen.rerender(<Row thread={thread} statusPill={<span>Gate</span>} />);
    expect(label()).toBeNull();
    expect(describedText(screen.container)).toEqual(["Gate"]);
  });

  it("draws the role after the repository name and the pill", async () => {
    await using screen = await render(
      <Row roleLabel="Driver" statusPill={<span data-testid="pill">Gate</span>} />,
    );
    const name = screen.getByText("acme").element();
    expect(name.nextElementSibling!.textContent).toBe("· Driver");
    expect(screen.getByTestId("pill").elements()).toHaveLength(1);
    expect(describedText(screen.container)).toEqual(["Gate"]);
    expect(screen.container.querySelector("[data-watcher-label]")).toBeNull();
    expect(card(screen.container).getAttribute("aria-label")).not.toContain("shell");
  });

  it("keeps the role when the repository name is hidden", async () => {
    await using screen = await render(
      <Row roleLabel="Driver" layout={resolveSidebarRowLayout({ hidden: ["projectName"] })} />,
    );
    expect(screen.getByText("· Driver").elements()).toHaveLength(1);
  });

  it("is unchanged without workspace details", async () => {
    const onThreadActivate = vi.fn();
    await using screen = await render(<Row onThreadActivate={onThreadActivate} />);
    expect(screen.container.querySelector("[data-watcher-label]")!.textContent).toBe("shell");
    expect(screen.container.textContent).not.toContain("Driver");
    expect(card(screen.container).getAttribute("aria-describedby")).toBeNull();
    expect(cardHeight(screen.container)).toBe(60);
    card(screen.container).focus();
    await userEvent.keyboard("{Enter}");
    expect(onThreadActivate).toHaveBeenCalledTimes(1);
  });
});
