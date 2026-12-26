import "~/index.css";

import { minuteTick } from "@t3tools/client-runtime/clock";
import {
  AuthOrchestrationReadScope,
  EnvironmentId,
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  QuestionInboxError,
  ThreadId,
  WS_METHODS,
  type DispatchFixLoop,
  type DispatchFixTry,
  type QuestionAnswerInput,
  type QuestionIdInput,
  type QuestionInboxItem,
  type QuestionInboxState,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page } from "vite-plus/test/browser";

import {
  addSecondEnvironment,
  answerRpc,
  ENVIRONMENT_ID,
  installFakeDriver,
  installFakeEnvironment,
  threadWithHistory,
} from "../../../test/fakeEnvironment";
import { act, render, type Screen } from "../../../test/render";
import { cardPresence } from "../core/cardPresence.logic";

await installFakeDriver();
const { AppAtomRegistryProvider, appAtomRegistry } = await import("~/rpc/atomRegistry");
const { PluginCardTimelineRow } = await import("~/components/chat/PluginCardTimelineRow");
const { TimelineRowCtx } = await import("~/components/chat/timelineRowContext");
const { DispatchRunProgressCard } = await import("./DispatchRunProgressCard");
const { finishTestAfter, loadRoutes, openApp } = await import("../../../test/openApp");
const { useRightPanelStore } = await import("~/rightPanelStore");

const environmentId = ENVIRONMENT_ID;
const threadId = ThreadId.make("driver");
const coordinatorId = ThreadId.make("coordinator");
const planningId = ThreadId.make("planning");
const start = "2026-12-05T09:48:00Z";
const askedAt = "2026-12-05T09:58:00Z";
const now = "2026-12-05T10:00";
const faultText = "x".repeat(200);
const longTitle = "The page that opens when you choose a ticket from the list";
const labels = [
  "Try rewriting the smallest part that leaves the ticket on the wrong page",
  "Have the driver update both the ticket and the page it returns to",
  "Let the fixer update the other file that handles closing the ticket",
] as const;
const decision = { dir: "/repo", id: "fix-decision" };
const path = (thread: ThreadId) => `/${environmentId}/${thread}`;
await loadRoutes(path(threadId), path(planningId));

const attempt = (overrides: Partial<DispatchFixTry> = {}): DispatchFixTry => ({
  number: 2,
  state: "fixing",
  startedAt: "2026-12-05T09:56:00Z",
  endedAt: null,
  ...overrides,
});

const loop = (overrides: Partial<DispatchFixLoop> = {}): DispatchFixLoop => ({
  state: "working",
  step: 3,
  stepsTotal: 7,
  title: longTitle,
  faults: [
    {
      taskId: "ticket",
      task: "Ticket page",
      text: faultText,
      tries: [
        attempt({ number: 1, state: "failed", startedAt: start, endedAt: "2026-12-05T09:53:00Z" }),
        attempt(),
      ],
    },
  ],
  startedAt: start,
  endedAt: null,
  gateFailedAt: null,
  asked: null,
  ...overrides,
});
const asked = loop({ state: "asked", asked: { at: askedAt, decision, answer: null } });
const fixed = loop({
  state: "fixed",
  endedAt: "2026-12-05T10:00:00Z",
  faults: [
    {
      ...asked.faults[0]!,
      tries: [
        attempt({ number: 1, state: "failed", startedAt: start, endedAt: "2026-12-05T09:53:00Z" }),
        attempt({ state: "fixed", endedAt: "2026-12-05T10:00:00Z" }),
      ],
    },
  ],
});

const question: QuestionInboxItem = {
  id: "question",
  source: "question",
  decision,
  question: "What should happen when a ticket is closed?",
  initiative: null,
  options: [
    { key: "try-again", label: labels[0] },
    { key: "take-over", label: labels[1] },
    { key: "allow-outside", label: labels[2] },
  ],
  protected: true,
  estimateUsd: null,
  raisedAt: askedAt,
  endsAt: null,
  parkedAt: null,
  threads: [{ threadId, title: "Build Ticket page" }],
  threadCount: 1,
  earlier: {
    threadId,
    messageId: MessageId.make("earlier-message"),
    at: start,
    quote: "Start with the ticket page",
  },
  changed: null,
  wouldPick: null,
  pending: null,
  progress: null,
};

const inbox = (questions: ReadonlyArray<QuestionInboxItem> = [question]): QuestionInboxState => ({
  status: "ok",
  asOf: `${now}:00Z`,
  chiefThreadId: null,
  questions,
  questionTotal: questions.length,
  parked: [],
  notCounted: { coordinator: 0, agents: 0 },
  ready: [],
  olderTotal: 0,
  lastRefusal: null,
});

function setup(
  initial: QuestionInboxState | "missing" | "failed" | null = null,
  coordinator: "known" | "unknown" | "missing" = "known",
  withTimeline = false,
) {
  const stack = new DisposableStack();
  vi.setSystemTime(new Date(`${now}:00Z`));
  stack.defer(() => vi.useRealTimers());
  appAtomRegistry.reset();
  stack.defer(() => appAtomRegistry.reset());

  let latest = typeof initial === "string" ? null : initial;
  const listeners = new Set<(state: QuestionInboxState) => void>();
  const states = Stream.callback<QuestionInboxState>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const listener = (state: QuestionInboxState) => void Queue.offerUnsafe(queue, state);
        listeners.add(listener);
        if (latest !== null) listener(latest);
        return listener;
      }),
      (listener) => Effect.sync(() => void listeners.delete(listener)),
    ),
  );
  const subscribe = vi.fn((input: unknown) => {
    expect(input).toEqual({});
    if (initial === "missing") return Stream.die("Unknown request tag: questionInbox.subscribe");
    if (initial === "failed") return Stream.die("Could not read the question list");
    return states;
  });
  const unexpected = (input: unknown): never => {
    throw new Error(`Unexpected question action: ${JSON.stringify(input)}`);
  };
  const answer =
    vi.fn<(input: QuestionAnswerInput) => Effect.Effect<void, QuestionInboxError>>(unexpected);
  const undo =
    vi.fn<(input: QuestionIdInput) => Effect.Effect<void, QuestionInboxError>>(unexpected);
  const notNeeded =
    vi.fn<(input: QuestionIdInput) => Effect.Effect<void, QuestionInboxError>>(unexpected);
  stack.use(
    installFakeEnvironment([
      {
        ...threadWithHistory(threadId, withTimeline ? 1 : 0),
        title: "Build Ticket page",
        shell: {
          overseenByThreadId: coordinator === "unknown" ? null : coordinatorId,
          ...(withTimeline
            ? { driverFor: { threadId: planningId, title: "Ticket page plan" } }
            : {}),
        },
      },
      ...(coordinator === "known"
        ? [{ id: coordinatorId, title: "Ticket coordinator", runs: [], items: [] }]
        : []),
      ...(withTimeline ? [{ ...threadWithHistory(planningId, 1), title: "Ticket page plan" }] : []),
    ]),
  );
  stack.use(answerRpc(WS_METHODS.questionInboxSubscribe, subscribe));
  stack.use(answerRpc(WS_METHODS.questionInboxAnswer, answer));
  stack.use(answerRpc(WS_METHODS.questionInboxUndo, undo));
  stack.use(answerRpc(WS_METHODS.questionInboxNotNeeded, notNeeded));
  stack.use(
    answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata, (input) => {
      expect(input).toEqual({ threadIds: [coordinatorId] });
      return Effect.succeed({});
    }),
  );

  return {
    answer,
    undo,
    notNeeded,
    subscribe,
    push: (state: QuestionInboxState) =>
      act(() => {
        latest = state;
        for (const listener of listeners) listener(state);
      }),
    [Symbol.dispose]: () => stack.dispose(),
  };
}

function runCard(fixLoop: DispatchFixLoop) {
  return {
    kind: "dispatch.runProgress",
    id: "dispatch.runProgress:ticket",
    threadId,
    placement: { type: "time", at: start },
    updatedAt: start,
    actions: [],
    data: {
      runId: "run",
      dir: decision.dir,
      part: "tickets",
      wave: 1,
      initiative: null,
      spec: "ticket.md",
      outcome: "aborted",
      reason: null,
      phases: [],
      phasesTotal: 0,
      startedAt: start,
      settledAt: null,
      costUsd: null,
      fixLoop,
    },
  } as const;
}

function Timeline({
  value,
  environmentId,
}: {
  value: DispatchFixLoop;
  environmentId: EnvironmentId;
}) {
  const [expanded, setExpanded] = useState(false);
  const card = runCard(value);
  return (
    <TimelineRowCtx
      value={
        {
          activeThreadEnvironmentId: environmentId,
          timestampFormat: "24-hour",
          onToggleWorkGroup: () => setExpanded((previous) => !previous),
        } as unknown as React.ContextType<typeof TimelineRowCtx>
      }
    >
      <PluginCardTimelineRow
        row={{
          kind: "plugin-card",
          id: `plugin-card:${card.id}`,
          createdAt: start,
          card,
          presence: cardPresence(card, [card]),
          collapsed: !expanded,
        }}
      />
    </TimelineRowCtx>
  );
}

function card(value: DispatchFixLoop, timeline = false, environmentId = ENVIRONMENT_ID) {
  return (
    <AppAtomRegistryProvider>
      <div className="chat-content-lane px-3 pt-3">
        {timeline ? (
          <Timeline value={value} environmentId={environmentId} />
        ) : (
          <DispatchRunProgressCard
            card={runCard(value)}
            environmentId={environmentId}
            threadRef={{ environmentId, threadId }}
          />
        )}
      </div>
    </AppAtomRegistryProvider>
  );
}

async function phone(): Promise<AsyncDisposable> {
  const previous = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(390, 844);
  return { [Symbol.asyncDispose]: () => page.viewport(previous.width, previous.height) };
}

it.each([
  { width: 390, height: 844 },
  { width: 1280, height: 800 },
])(
  "loads the run card and driver link through the app at $width pixels",
  async ({ width, height }) => {
    await using stack = new AsyncDisposableStack();
    finishTestAfter(stack);
    const previous = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(width, height);
    stack.defer(() => page.viewport(previous.width, previous.height));
    useRightPanelStore.setState(useRightPanelStore.getInitialState());
    stack.use(setup(null, "known", true));
    stack.use(
      answerRpc(WS_METHODS.pluginCardsSubscribeThread, (input: { threadId: ThreadId }) => {
        expect([threadId, planningId]).toContain(input.threadId);
        const cards = input.threadId === threadId ? [runCard(fixed)] : [];
        return Stream.concat(Stream.succeed({ threadId: input.threadId, cards }), Stream.never);
      }),
    );
    const app = stack.use(await openApp(path(threadId)));
    const folded = app.getByRole("button", { name: "Step 3 fixed on the second try · 12 min" });
    await expect.element(folded).toBeVisible();
    await expect.element(folded).toHaveAttribute("aria-expanded", "false");
    await folded.click();
    await expect.element(app.getByText("Try 2, fixed · 4 min", { exact: true })).toBeVisible();
    await folded.click();
    await expect.element(folded).toHaveAttribute("aria-expanded", "false");
    const toggleDetails = app.getByRole("button", { name: "Toggle thread details panel" });
    if (toggleDetails.element().getAttribute("aria-pressed") !== "true") {
      await toggleDetails.click();
    }
    const planning = page.getByRole("button", { name: /Ticket page plan.*Driver for/ });
    await expect.element(planning.getByText("Driver for", { exact: true })).toBeVisible();
    await planning.click();
    await vi.waitFor(() => expect(app.router.state.location.pathname).toBe(path(planningId)));
  },
);

function checkFits(screen: Screen) {
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
  const nodes = [...screen.container.querySelectorAll<HTMLElement>("*")].filter(
    (element) => element.getClientRects().length > 0 && !element.closest(".sr-only"),
  );
  expect(nodes.filter((element) => element.getBoundingClientRect().right > 390)).toEqual([]);
  expect(
    nodes.filter(
      (element) =>
        [...element.childNodes].some(
          (child) => child.nodeType === Node.TEXT_NODE && child.textContent?.trim(),
        ) &&
        element.clientWidth > 0 &&
        element.scrollWidth > element.clientWidth,
    ),
  ).toEqual([]);
}

function touchPoint(control: Element) {
  control.scrollIntoView({ block: "center" });
  const { x, y, width, height } = control.getBoundingClientRect();
  const touch = { x: x + width / 2, y: y + height / 2 };
  expect(height).toBeGreaterThanOrEqual(44);
  for (const offset of [-20, 20]) {
    expect(control.contains(document.elementFromPoint(touch.x, touch.y + offset))).toBe(true);
  }
  return touch;
}

async function tap(control: Element) {
  const touch = touchPoint(control);
  const session = cdp();
  await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [touch] });
  await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

it.each([
  ["waiting", "waiting its turn"],
  ["fixing", "fixing now"],
  ["checking", "checking"],
  ["reviewing", "reviewer checking"],
  ["failed", "still there"],
  ["fixed", "fixed"],
] as const)("fits a %s try at phone width and keeps the complete trail", async (state, label) => {
  await using _phone = await phone();
  using _view = setup();
  const value = loop({
    faults: [
      {
        ...asked.faults[0]!,
        tries: [asked.faults[0]!.tries[0]!, attempt({ state, startedAt: "2026-12-05T09:59:30Z" })],
      },
    ],
  });
  await using screen = await render(card(value));
  await expect
    .element(screen.getByText(`Step 3 of 7 · ${longTitle}`, { exact: true }))
    .toBeVisible();
  expect(screen.getByText(faultText, { exact: true }).element().textContent).toBe(faultText);
  expect(screen.getByRole("list").element().textContent).toBe(
    `Try 1, still there · 5 minTry 2, ${label} · just started`,
  );
  checkFits(screen);
});

it.each([
  [asked, "Asked the coordinator · 2 min"],
  [loop({ state: "stopped" }), "The fixer stopped. It goes on when the driver restarts it."],
  [loop({ state: "taken-over" }), "The driver is fixing it"],
  [{ ...fixed, gateFailedAt: "2026-12-05T10:01:00Z" }, "Fixed, but the step’s checks failed"],
] as const)("fits the $state moment at phone width", async (value, label) => {
  await using _phone = await phone();
  using _view = setup();
  await using screen = await render(card(value, true));
  await expect.element(screen.getByText(label, { exact: true }).first()).toBeVisible();
  expect(screen.getByRole("button").elements()).toEqual([]);
  if (value.state === "stopped") expect(screen.container.querySelector("[data-live]")).toBeNull();
  if (value.gateFailedAt) {
    expect(screen.container.querySelector(".lucide-x.text-destructive-foreground")).not.toBeNull();
    expect(screen.container.querySelector(".text-success")).toBeNull();
  }
  checkFits(screen);
});

it.each([
  ["loading", null],
  ["empty", inbox([])],
  ["missing", "missing"],
  ["failed", "failed"],
  ["unknown", { ...inbox(), asOf: null }],
] as const)("keeps the coordinator link while the question list is %s", async (_name, result) => {
  using view = setup(result);
  await using screen = await render(card(asked));
  await expect
    .element(screen.getByText("Asked the coordinator · 2 min", { exact: true }))
    .toBeVisible();
  await expect.element(screen.getByRole("link", { name: "Ticket coordinator" })).toBeVisible();
  expect(screen.getByRole("button").elements()).toEqual([]);
  expect(view.subscribe).toHaveBeenCalledWith({});
});

it.each(["unknown", "missing"] as const)(
  "omits the chip for a coordinator that is %s",
  async (reason) => {
    using _view = setup(null, reason);
    await using screen = await render(card(asked));
    await expect.element(screen.getByText("Asked the coordinator · 2 min")).toBeVisible();
    expect(screen.getByRole("link").elements()).toEqual([]);
  },
);

it("opens the coordinator by touch with no question to answer", async () => {
  await using _phone = await phone();
  using _view = setup();
  await using screen = await render(card(asked, true), { router: `/${environmentId}/driver` });
  const chip = screen.getByRole("link", { name: "Ticket coordinator" });
  await expect.element(chip).toBeVisible();
  await tap(chip.element());
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe(`/${environmentId}/coordinator`),
  );
});

const commandInput = { id: question.id };
const pending = { ...question, pending: { label: labels[0], until: "2026-12-05T10:00:30Z" } };

it("offers the real answer buttons and Undo on a phone as the inbox changes", async () => {
  await using _phone = await phone();
  using view = setup();
  view.answer.mockImplementation((input) => {
    expect(input).toEqual({ id: question.id, optionKey: "try-again" });
    return Effect.void;
  });
  view.undo.mockImplementation((input) => {
    expect(input).toEqual(commandInput);
    return Effect.void;
  });
  view.notNeeded.mockImplementation((input) => {
    expect(input).toEqual(commandInput);
    return Effect.void;
  });
  await using screen = await render(card(asked, true));
  await view.push(inbox());
  await expect
    .element(screen.getByText("The coordinator needs your pick", { exact: true }).first())
    .toBeVisible();
  expect(
    screen
      .getByRole("button")
      .elements()
      .map((button) => button.textContent),
  ).toEqual([...labels, "Not needed"]);
  expect(screen.container.textContent).not.toMatch(/asked in 1 thread|Start with the ticket page/);
  checkFits(screen);
  for (const label of labels) {
    touchPoint(screen.getByRole("button", { name: label, exact: true }).element());
  }
  await tap(screen.getByRole("button", { name: labels[0] }).element());
  await vi.waitFor(() => expect(view.answer).toHaveBeenCalledTimes(1));
  await view.push(inbox([pending]));
  const undo = screen.getByRole("button", { name: /^Undo/ });
  await expect.element(undo).toHaveTextContent("Undo (30 s)");
  await tap(undo.element());
  await vi.waitFor(() => expect(view.undo).toHaveBeenCalledTimes(1));
  await view.push(inbox());
  const notNeeded = screen.getByRole("button", { name: "Not needed" });
  await expect.element(notNeeded).toBeEnabled();
  await tap(notNeeded.element());
  await vi.waitFor(() => expect(view.notNeeded).toHaveBeenCalledTimes(1));
  await view.push(inbox([]));
  await expect.element(screen.getByText("Asked the coordinator · 2 min")).toBeVisible();
  expect(screen.getByRole("button").elements()).toEqual([]);
});

it.each([
  [
    new QuestionInboxError({ reason: "refused", detail: "The decision changed." }),
    "The decision changed.",
  ],
  [new QuestionInboxError({ reason: "closed" }), "This question is already closed"],
  [new QuestionInboxError({ reason: "dp-missing" }), "dispatch is not installed"],
  [new QuestionInboxError({ reason: "nowhere-to-answer" }), "Open the thread to answer"],
  [new QuestionInboxError({ reason: "failed" }), "The answer wasn't recorded. Try again."],
] as const)("keeps the question answerable after %s", async (error, label) => {
  using view = setup(inbox());
  view.answer.mockImplementation((input) => {
    expect(input).toEqual({ id: question.id, optionKey: "try-again" });
    return Effect.fail(error);
  });
  await using screen = await render(card(asked));
  const button = screen.getByRole("button", { name: labels[0] });
  await button.click();
  await expect.element(screen.getByRole("alert")).toHaveTextContent(label);
  await button.click();
  await vi.waitFor(() => expect(view.answer).toHaveBeenCalledTimes(2));
});

it("keeps a protected question read-only when the environment refuses operation", async () => {
  using _view = setup();
  const readOnly = EnvironmentId.make("read-only-environment");
  await using _connection = await addSecondEnvironment([], {
    environmentId: readOnly,
    label: "Read-only environment",
    scopes: [AuthOrchestrationReadScope],
    answers: {
      [WS_METHODS.questionInboxSubscribe]: () =>
        Stream.concat(Stream.succeed(inbox()), Stream.never),
    },
  });
  await using screen = await render(card(asked, false, readOnly));
  await expect.element(screen.getByText(question.question)).toBeVisible();
  expect(screen.getByRole("button").elements()).toEqual([]);
});

it("shows a refusal if dispatch closes the Undo window before the tap arrives", async () => {
  using view = setup(inbox([pending]));
  view.undo.mockImplementation((input) => {
    expect(input).toEqual(commandInput);
    return Effect.fail(new QuestionInboxError({ reason: "too-late" }));
  });
  await using screen = await render(card(asked));
  await screen.getByRole("button", { name: "Undo (30 s)" }).click();
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Too late to undo");
  await view.push({ ...inbox([pending]), asOf: pending.pending.until });
  await expect.element(screen.getByRole("button", { name: /^Undo/ })).not.toBeInTheDocument();
});

it("leaves the choices available when Not needed is refused", async () => {
  using view = setup(inbox());
  view.notNeeded.mockImplementation((input) => {
    expect(input).toEqual(commandInput);
    return Effect.fail(
      new QuestionInboxError({ reason: "refused", detail: "This question is protected." }),
    );
  });
  await using screen = await render(card(asked));
  await screen.getByRole("button", { name: "Not needed" }).click();
  await expect.element(screen.getByRole("alert")).toHaveTextContent("This question is protected.");
  expect(
    screen
      .getByRole("button")
      .elements()
      .map((button) => button.textContent),
  ).toEqual([...labels, "Not needed"]);
});

it.each([
  ["try-again", "You picked “Try again”"],
  ["take-over", "You picked “The driver takes over”"],
  ["allow-outside", "You picked “Let it change the other file”"],
  ["another-choice", "You answered"],
] as const)("shows %s before the next try", async (choice, label) => {
  using _view = setup();
  const value = loop({
    asked: {
      at: askedAt,
      decision,
      answer: { at: "2026-12-05T09:59:30Z", choice, byPerson: true },
    },
    faults: [
      {
        ...asked.faults[0]!,
        tries: [
          asked.faults[0]!.tries[0]!,
          attempt({ number: 3, startedAt: "2026-12-05T09:59:30Z" }),
        ],
      },
    ],
  });
  await using screen = await render(card(value));
  expect(screen.getByRole("list").element().textContent).toBe(
    `Try 1, still there · 5 min${label}Try 3, fixing now · just started`,
  );
});

it("unfolds and refolds the fixed trail by touch under reduced motion", async () => {
  await using _phone = await phone();
  const session = cdp();
  await session.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "reduce" }],
  });
  await using _motion = {
    [Symbol.asyncDispose]: async () => {
      await session.send("Emulation.setEmulatedMedia", { features: [] });
    },
  };
  using _view = setup();
  await using screen = await render(card(fixed, true));
  const summary = screen.getByRole("button", { name: "Step 3 fixed on the second try · 12 min" });
  await expect.element(summary).toHaveAttribute("aria-expanded", "false");
  expect(summary.element().querySelector(".lucide-check.text-success")).not.toBeNull();
  expect(screen.getByRole("list").elements()).toEqual([]);
  await tap(summary.element());
  await expect.element(summary).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText("Try 2, fixed · 4 min")).toBeVisible();
  expect(screen.container.getAnimations({ subtree: true })).toEqual([]);
  checkFits(screen);
  await tap(summary.element());
  await expect.element(summary).toHaveAttribute("aria-expanded", "false");
  expect(screen.getByRole("list").elements()).toEqual([]);
  expect(screen.container.querySelector("time")).toBeNull();
});

it("renders each fault with its own task name and ordered trail", async () => {
  using _view = setup();
  const faults = [
    asked.faults[0]!,
    {
      taskId: "search",
      task: "Search",
      text: "Filters reset",
      tries: [attempt({ number: 1, state: "reviewing" })],
    },
  ];
  await using screen = await render(card(loop({ faults })));
  expect(
    screen
      .getByRole("list")
      .elements()
      .map((entry) => [entry.previousElementSibling?.textContent, entry.textContent]),
  ).toEqual([
    [`Ticket page · ${faultText}`, "Try 1, still there · 5 minTry 2, fixing now · 4 min"],
    ["Search · Filters reset", "Try 1, reviewer checking · 4 min"],
  ]);
});

it.each([
  [12, 12],
  [13, 1],
] as const)("draws %i steps with %i progress bar segments", async (total, segments) => {
  using _view = setup();
  await using screen = await render(card(loop({ stepsTotal: total })));
  const bar = screen.getByRole("progressbar", { name: `Step 3 of ${total}` }).element();
  expect(bar.children).toHaveLength(segments);
  if (total === 12) {
    expect([...bar.children].map((segment) => segment.getAttribute("data-step-state"))).toEqual([
      "done",
      "done",
      "current",
      ...Array.from({ length: 9 }, () => "pending"),
    ]);
  }
});

it("announces a changed try or moment once without reading the passing minutes", async () => {
  using _view = setup();
  await using screen = await render(card(loop()));
  const status = screen.getByRole("status");
  expect(status.element().textContent).toBe("Try 2, fixing now");
  const changes: string[] = [];
  const observer = new MutationObserver(() => changes.push(status.element().textContent ?? ""));
  observer.observe(status.element(), { subtree: true, characterData: true, childList: true });
  using _observer = { [Symbol.dispose]: () => observer.disconnect() };
  using _minute = vi.spyOn(minuteTick, "getSnapshot").mockReturnValue("2026-12-05T10:01");
  await screen.rerender(card(loop()));
  await expect.element(screen.getByText("Try 2, fixing now · 5 min")).toBeVisible();
  const reviewing = [{ ...asked.faults[0]!, tries: [attempt({ state: "reviewing" })] }];
  await screen.rerender(card(loop({ faults: reviewing })));
  await screen.rerender(card(asked));
  expect(changes).toEqual(["Try 2, reviewer checking", "Asked the coordinator"]);
});
