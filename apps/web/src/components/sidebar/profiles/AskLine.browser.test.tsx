import "~/index.css";

import type { ThreadAsk } from "@t3tools/client-runtime/state/sidebar-profiles/attention";
import type { ThreadPullRequestLink } from "@t3tools/contracts";
import type { ComponentProps } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { makeThreadFixture } from "../../../test-fixtures";
import { render } from "../../../../test/render";
import { SharedTooltipProvider } from "../../ui/shared-tooltip";
import { DEFAULT_SIDEBAR_ROW_LAYOUT, resolveSidebarRowLayout } from "../sidebarRowLayout";
import { SidebarThreadRow } from "../SidebarThreadRow";
import { AskLine } from "./AskLine";

const NOW_MS = Date.parse("2026-12-22T10:30:00.000Z");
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
const dismissButton = (container: HTMLElement) =>
  Array.from(container.querySelectorAll("button")).find((button) =>
    button.textContent?.includes("Dismiss"),
  );

describe("AskLine", () => {
  it.each([
    ["question", "Has a question", "lucide-message-circle-question"],
    ["possible-question", "Has a question", "lucide-message-circle-question"],
    ["approval", "Needs approval", "lucide-shield-question"],
    ["action", "Waiting on you", "lucide-message-circle-question"],
    ["request", "Has a request", "lucide-message-circle-question"],
    ["decision", "Needs a decision", "lucide-message-circle-question"],
    ["failed", "Run failed", "lucide-message-circle-question"],
  ] as const)("names a %s whose words and age are unknown", async (kind, words, icon) => {
    await using screen = await render(
      <AskLine ask={ask({ kind, text: null, askedAt: null })} nowMs={NOW_MS} compact={false} />,
    );
    expect(screen.container.textContent).toBe(words);
    expect(screen.container.querySelector("svg")!.getAttribute("class")).toContain(icon);
  });

  it.each([
    { compact: false, kind: "question", more: 1, shown: "+1 more", spoken: "1 more question" },
    { compact: true, kind: "question", more: 1, shown: "+1", spoken: "1 more question" },
    { compact: true, kind: "question", more: 2, shown: "+2", spoken: "2 more questions" },
    { compact: false, kind: "question", more: 2, shown: "+2 more", spoken: "2 more questions" },
    { compact: false, kind: "action", more: 1, shown: "+1 more", spoken: "1 more action" },
  ] as const)(
    "shows $shown and says $spoken (compact: $compact)",
    async ({ compact, kind, more, shown, spoken }) => {
      await using screen = await render(
        <AskLine ask={ask({ kind, more })} nowMs={NOW_MS} compact={compact} />,
      );
      const [visible, heard] = screen.getByText(spoken).element().parentElement!.children;
      expect(visible!.textContent).toBe(shown);
      expect(visible!.getAttribute("aria-hidden")).toBe("true");
      expect(heard!.textContent).toBe(spoken);
      expect(screen.container.textContent).toContain("2 or 4 cores per job?");
      expect(screen.getByText("25m").elements()).toHaveLength(1);
    },
  );

  it("offers Dismiss on a possible question only", async () => {
    await using screen = await render(
      <AskLine ask={ask({})} nowMs={NOW_MS} compact={false} onDismiss={noop} />,
    );
    expect(dismissButton(screen.container)).toBeUndefined();
    expect(screen.container.textContent).not.toContain("more");

    await screen.rerender(
      <AskLine
        ask={ask({ kind: "possible-question" })}
        nowMs={NOW_MS}
        compact={false}
        onDismiss={noop}
      />,
    );
    expect(dismissButton(screen.container)!.getAttribute("aria-label")).toBe(
      "Dismiss possible question",
    );
  });
});

// Forced through the CSS rather than CDP touch emulation, which leaves the shared page unable to hover.
function forceCoarsePointer(): Disposable {
  const restore: Array<() => void> = [];
  const visit = (rules: CSSRuleList) => {
    for (const rule of rules) {
      if (rule instanceof CSSMediaRule && rule.media.mediaText === "(any-pointer: coarse)") {
        rule.media.mediaText = "all";
        restore.push(() => (rule.media.mediaText = "(any-pointer: coarse)"));
      }
      if ("cssRules" in rule) visit(rule.cssRules as CSSRuleList);
    }
  };
  for (const sheet of document.styleSheets) visit(sheet.cssRules);
  return { [Symbol.dispose]: () => restore.forEach((undo) => undo()) };
}

describe("a waiting row", () => {
  it("shows Dismiss without hover where a touch screen is present", async () => {
    await using screen = await render(
      <Row
        askLine={
          <AskLine
            ask={ask({ kind: "possible-question" })}
            nowMs={NOW_MS}
            compact={false}
            onDismiss={noop}
          />
        }
      />,
    );
    const width = () =>
      dismissButton(screen.container)!.parentElement!.getBoundingClientRect().width;
    expect(width()).toBeLessThanOrEqual(1);
    using _coarse = forceCoarsePointer();
    expect(width()).toBeGreaterThan(20);

    const button = dismissButton(screen.container)!;
    const box = button.getBoundingClientRect();
    const at = (y: number) => document.elementFromPoint(box.left + box.width / 2, y);
    // The row is not hit-testable until it has painted once.
    await vi.waitFor(() => expect(at(box.top + 1)).toBe(button));
    // Whole pixels: hit testing rounds, and the target ends where the card does.
    expect(at(box.top + 23)).toBe(button);
    const title = screen.getByText("Fix login").element().getBoundingClientRect();
    expect(at(title.bottom - 0.5)).not.toBe(button);
  });

  it("dismisses by pointer and by keyboard without opening the thread", async () => {
    const onDismiss = vi.fn();
    const onThreadClick = vi.fn();
    const onThreadActivate = vi.fn();
    await using screen = await render(
      <Row
        onThreadClick={onThreadClick}
        onThreadActivate={onThreadActivate}
        askLine={
          <AskLine
            ask={ask({ kind: "possible-question" })}
            nowMs={NOW_MS}
            compact={false}
            onDismiss={onDismiss}
          />
        }
      />,
    );
    const button = dismissButton(screen.container)!;
    const width = () => button.parentElement!.getBoundingClientRect().width;
    expect(width()).toBeLessThanOrEqual(1);

    await userEvent.hover(card(screen.container));
    expect(width()).toBeGreaterThan(20);
    await userEvent.click(button);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    await userEvent.unhover(card(screen.container));

    card(screen.container).focus();
    for (let stop = 0; stop < 6 && document.activeElement !== button; stop++) {
      await userEvent.tab();
    }
    expect(document.activeElement).toBe(button);
    expect(width()).toBeGreaterThan(20);
    await userEvent.keyboard("{Enter}");
    expect(onDismiss).toHaveBeenCalledTimes(2);
    expect(onThreadClick).not.toHaveBeenCalled();
    expect(onThreadActivate).not.toHaveBeenCalled();
  });

  it.each([
    ["the default layout", {}],
    ["a hidden bottom line", { bottom: [], hidden: ["environment", "branch", "pullRequest"] }],
    ["the title on the bottom line", { middle: [], bottom: ["title"] }],
  ])("draws the question as a third line under %s", async (_name, stored) => {
    await using screen = await render(
      <Row
        layout={resolveSidebarRowLayout(stored)}
        askLine={<AskLine ask={ask({})} nowMs={NOW_MS} compact={false} />}
      />,
    );
    const question = screen.getByText("2 or 4 cores per job?").element();
    const title = screen.getByText("Fix login").element();
    expect(title.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      question.getBoundingClientRect().top,
    );
    expect(cardHeight(screen.container)).toBe(78);
    expect(describedText(screen.container)).toEqual([
      expect.stringContaining("2 or 4 cores per job?"),
    ]);
  });

  it.each([
    ["shell", { pendingBackgroundTasks: [{ ...task, kind: "command" as const }] }],
    ["watch", { pendingBackgroundTasks: [{ ...task, kind: "monitor" as const }] }],
    ["CI", { pullRequests: [watchedPullRequest] }],
  ])("draws a pill in place of the row's own %s label", async (kind, watched) => {
    const thread = makeThreadFixture({ title: "Fix login", ...watched });
    const label = () => screen.container.querySelector("[data-watcher-label]");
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
