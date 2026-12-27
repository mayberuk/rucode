import "~/index.css";

import { minuteTick } from "@t3tools/client-runtime/clock";
import {
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  WS_METHODS,
  type DispatchFixLoop,
  type DispatchFixTry,
  type PluginCard,
  type QuestionInboxItem,
  type QuestionInboxState,
} from "@t3tools/contracts";
import { BUILT_IN_THEME_IDS } from "@t3tools/shared/themePalettes";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import {
  answerRpc,
  ENVIRONMENT_ID,
  installFakeDriver,
  installFakeEnvironment,
  threadWithHistory,
} from "../../../test/fakeEnvironment";
import { act, render, type Screen } from "../../../test/render";
import { cardPresence } from "../core/cardPresence.logic";

import { applyThemePalette } from "~/themePalette";

await installFakeDriver();
const { AppAtomRegistryProvider, appAtomRegistry } = await import("~/rpc/atomRegistry");
const { PluginCardTimelineRow } = await import("~/components/chat/PluginCardTimelineRow");
const { TimelineRowCtx } = await import("~/components/chat/timelineRowContext");
const { DispatchRunProgressCard } = await import("./DispatchRunProgressCard");
const { finishTestAfter, openApp } = await import("../../../test/openApp");
const { useRightPanelStore } = await import("~/rightPanelStore");

const environmentId = ENVIRONMENT_ID;
const threadId = ThreadId.make("driver");
const coordinatorId = ThreadId.make("coordinator");
const start = "2026-12-05T09:48:00Z";
const askedAt = "2026-12-05T09:58:00Z";
const now = "2026-12-05T10:00";
const faultText = "x".repeat(190);
const longTitle = "The page that opens when you choose a ticket from the list";
const decision = { dir: "/repo", id: "fix-decision" };
const path = (thread: ThreadId) => `/${environmentId}/${thread}`;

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
      kind: "finding",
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
const working = loop();
const asked = loop({
  state: "asked",
  asked: { at: askedAt, decision, answer: null },
  faults: [
    {
      ...working.faults[0]!,
      tries: [working.faults[0]!.tries[0]!, attempt({ state: "failed", endedAt: askedAt })],
    },
  ],
});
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
  question: "Step 3, task 1: the fix loop stopped. Run `dp wave fixloop 3` to continue.",
  initiative: null,
  options: [
    { key: "try-again", label: "Try once more" },
    { key: "take-over", label: "Let the main agent fix it" },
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
  stack.use(
    installFakeEnvironment([
      {
        ...threadWithHistory(threadId, withTimeline ? 1 : 0),
        title: "Build Ticket page",
        shell: {
          overseenByThreadId: coordinatorId,
        },
      },
      { id: coordinatorId, title: "Ticket coordinator", runs: [], items: [] },
    ]),
  );
  stack.use(answerRpc(WS_METHODS.questionInboxSubscribe, subscribe));
  stack.use(
    answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata, (input) => {
      expect(input).toEqual({ threadIds: [coordinatorId] });
      return Effect.succeed({});
    }),
  );

  return {
    subscribe,
    push: (state: QuestionInboxState) =>
      act(() => {
        latest = state;
        for (const listener of listeners) listener(state);
      }),
    [Symbol.dispose]: () => stack.dispose(),
  };
}

function runCard(fixLoop: DispatchFixLoop, reason: string | null = null) {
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
      reason,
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
  otherCards,
}: {
  value: DispatchFixLoop;
  otherCards: readonly PluginCard[];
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
          presence: cardPresence(card, [card, ...otherCards]),
          collapsed: !expanded,
        }}
      />
    </TimelineRowCtx>
  );
}

function card(
  value: DispatchFixLoop,
  timeline = false,
  otherCards: readonly PluginCard[] = [],
  failedChecks: string | null = null,
) {
  return (
    <AppAtomRegistryProvider>
      <div className="chat-content-lane px-3 pt-3">
        {timeline ? (
          <Timeline value={value} otherCards={otherCards} />
        ) : (
          <DispatchRunProgressCard
            card={runCard(value, failedChecks)}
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
])("loads the run card through the app at $width pixels", async ({ width, height }) => {
  await using stack = new AsyncDisposableStack();
  finishTestAfter(stack);
  const previous = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(width, height);
  stack.defer(() => page.viewport(previous.width, previous.height));
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  stack.use(setup(null, true));
  stack.use(
    answerRpc(WS_METHODS.pluginCardsSubscribeThread, (input: { threadId: ThreadId }) => {
      expect(input.threadId).toBe(threadId);
      return Stream.concat(Stream.succeed({ threadId, cards: [runCard(fixed)] }), Stream.never);
    }),
  );
  const app = stack.use(await openApp(path(threadId)));
  const folded = app.getByRole("button", {
    name: `${longTitle} · Step 3 of 7 · Fixed on the second try · 12 min`,
  });
  await expect.element(folded).toBeVisible();
  await expect.element(folded).toHaveAttribute("aria-expanded", "false");
  await folded.click();
  await expect.element(app.getByText("Try 2, fixed · 4 min", { exact: true })).toBeVisible();
  await folded.click();
  await expect.element(folded).toHaveAttribute("aria-expanded", "false");
});

it.each([
  { width: 390, height: 844 },
  { width: 1280, height: 800 },
])("keeps a working card close to the reply at $width pixels", async ({ width, height }) => {
  await using stack = new AsyncDisposableStack();
  finishTestAfter(stack);
  const previous = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(width, height);
  stack.defer(() => page.viewport(previous.width, previous.height));
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  stack.use(setup(null, true));
  stack.use(
    answerRpc(WS_METHODS.pluginCardsSubscribeThread, () =>
      Stream.concat(Stream.succeed({ threadId, cards: [runCard(working)] }), Stream.never),
    ),
  );
  const app = stack.use(await openApp(path(threadId)));
  const region = app.getByRole("region", { name: "Ticket page" });
  await expect.element(region).toBeVisible();
  const reply = app.getByText("so the layout no longer jumps.", { exact: false });
  await expect.element(reply).toBeVisible();
  const gap =
    region.element().getBoundingClientRect().top - reply.element().getBoundingClientRect().bottom;
  expect(gap).toBeGreaterThanOrEqual(16);
  expect(gap).toBeLessThanOrEqual(36);
});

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
        tries: [
          asked.faults[0]!.tries[0]!,
          attempt({
            state,
            startedAt: "2026-12-05T09:59:30Z",
            endedAt: state === "fixed" || state === "failed" ? `${now}:00Z` : null,
          }),
        ],
      },
    ],
  });
  await using screen = await render(card(value));
  const region = screen.getByRole("region", { name: "Ticket page", exact: true });
  await expect.element(region.getByText("Step 3 of 7", { exact: true })).toBeVisible();
  await expect.element(region.getByRole("heading", { name: "Ticket page" })).toBeVisible();
  const currentLabel = region.getByRole("listitem").last().element().querySelector("strong");
  if (state !== "failed" && state !== "fixed") {
    expect(currentLabel?.textContent).toBe(`Try 2, ${label}`);
    const previous = region.getByText("Try 1, still there · 5 min", { exact: true }).element();
    const previousStyle = getComputedStyle(previous);
    const currentStyle = getComputedStyle(currentLabel!);
    expect(Number(currentStyle.fontWeight)).toBeGreaterThan(Number(previousStyle.fontWeight));
    expect(currentStyle.color).not.toBe(previousStyle.color);
  } else {
    expect(currentLabel).toBeNull();
  }
  expect(screen.getByRole("list").element().textContent).toBe(
    `Try 1, still there · 5 minTry 2, ${label} · ${state === "fixed" || state === "failed" ? "under a minute" : "just started"}`,
  );
  checkFits(screen);
});

const canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
const luminance = (...layers: string[]) => {
  canvas.clearRect(0, 0, 1, 1);
  for (const color of layers) {
    canvas.fillStyle = color;
    canvas.fillRect(0, 0, 1, 1);
  }
  const [r, g, b] = [...canvas.getImageData(0, 0, 1, 1).data].map((channel) => {
    const unit = channel / 255;
    return unit <= 0.04045 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};

const keepTheme = () => {
  const root = document.documentElement;
  const theme = root.dataset.themeId ?? "system";
  const wasDark = root.classList.contains("dark");
  return {
    [Symbol.dispose]: () => {
      root.classList.toggle("dark", wasDark);
      applyThemePalette(theme, wasDark ? "dark" : "light");
    },
  };
};

const work = "Print the order total";
const sentence = "The total is missing on the second page.";
const tryOf = (
  number: number,
  state: DispatchFixTry["state"],
  startedAt: string,
  endedAt: string | null = null,
): DispatchFixTry => ({
  number,
  state,
  startedAt: `2026-12-05T${startedAt}:00Z`,
  endedAt: endedAt === null ? null : `2026-12-05T${endedAt}:00Z`,
});
const bug = (
  tries: ReadonlyArray<DispatchFixTry>,
  overrides: Partial<DispatchFixLoop["faults"][number]> = {},
): DispatchFixLoop["faults"][number] => ({
  taskId: "total",
  task: work,
  kind: "finding",
  text: `Total missing: ${sentence}`,
  tries,
  ...overrides,
});
const step = (overrides: Partial<DispatchFixLoop> = {}): DispatchFixLoop => ({
  ...working,
  step: 1,
  stepsTotal: 1,
  title: work,
  faults: [bug([tryOf(1, "fixing", "09:56")])],
  ...overrides,
});
const askedNow = {
  at: `${now}:00Z`,
  reason: "two-failed",
  decision,
  answer: null,
};
const answeredWith = (choice: string, byPerson = true) => ({
  ...askedNow,
  answer: { choice, byPerson, at: `${now}:00Z` },
});
const twoFailed = [
  bug([tryOf(1, "failed", "09:48", "09:53"), tryOf(2, "failed", "09:53", "09:53")]),
];
const twoFailedLines = ["Try 1, still there · 5 min", "Try 2, still there · under a minute"];
const waits = [
  "Waiting for your answer: should the fixer try again, or the main agent take over?",
  "Answer",
];

interface Case {
  readonly state: string;
  readonly loop: DispatchFixLoop;
  readonly lines: ReadonlyArray<string>;
  readonly inbox?: QuestionInboxState;
  readonly failedChecks?: string;
}

const CASES: ReadonlyArray<Case> = [
  {
    state: "fixing, in a plan of five steps",
    loop: step({ step: 2, stepsTotal: 5 }),
    lines: [work, "Step 2 of 5", sentence, "Try 1, fixing now · 4 min"],
  },
  {
    state: "reviewer checking",
    loop: step({ faults: [bug([tryOf(1, "reviewing", "10:00")])] }),
    lines: [work, sentence, "Try 1, reviewer checking · just started"],
  },
  {
    state: "waiting its turn",
    loop: step({ faults: [bug([tryOf(1, "waiting", "09:59")])] }),
    lines: [work, sentence, "Try 1, waiting its turn · 1 min"],
  },
  {
    state: "between two tries",
    loop: step({ faults: [bug([tryOf(1, "failed", "09:56", "09:58")])] }),
    lines: [work, sentence, "Try 1, still there · 2 min", "The fixer is working on it"],
  },
  {
    state: "one of two bugs fixed",
    loop: step({
      faults: [
        bug([tryOf(1, "failed", "09:48", "09:53"), tryOf(2, "fixing", "09:53")]),
        bug([tryOf(1, "fixed", "09:48", "09:52")], {
          taskId: "search",
          task: "Match search words",
          text: "Two-word search is empty: Searching with two words finds nothing.",
        }),
      ],
    }),
    lines: [
      "Match search words",
      "Searching with two words finds nothing.",
      "Try 1, fixed · 4 min",
      work,
      sentence,
      "Try 1, still there · 5 min",
      "Try 2, fixing now · 7 min",
    ],
  },
  {
    state: "a try of several hours",
    loop: step({
      faults: [bug([tryOf(1, "failed", "06:39", "08:08"), tryOf(2, "fixing", "08:08")])],
    }),
    lines: [work, sentence, "Try 1, still there · 89 min", "Try 2, fixing now · 1 h 52 min"],
  },
  {
    state: "another agent decides",
    loop: step({
      state: "asked",
      faults: twoFailed,
      asked: { ...askedNow, at: "2026-12-05T08:30:00Z" },
    }),
    inbox: inbox([]),
    lines: [
      work,
      sentence,
      ...twoFailedLines,
      "Another agent is deciding what to do next · 1 h 30 min",
    ],
  },
  {
    state: "waits for the person",
    loop: step({
      state: "asked",
      faults: twoFailed,
      asked: { ...askedNow, reason: "outside", widenFiles: ["label.sh"] },
    }),
    inbox: inbox([{ ...question, raisedAt: `${now}:00Z` }]),
    lines: [work, sentence, ...twoFailedLines, ...waits],
  },
  {
    state: "asks for one more file",
    loop: step({
      state: "asked",
      faults: twoFailed,
      asked: { ...askedNow, widenFiles: ["label.sh"] },
    }),
    inbox: inbox([
      {
        ...question,
        options: [{ key: "widen", label: "Also let it change" }, ...question.options],
        raisedAt: `${now}:00Z`,
      },
    ]),
    lines: [
      work,
      sentence,
      ...twoFailedLines,
      "Waiting for your answer: may the fixer change another file the fix needs?",
      "Answer",
    ],
  },
  {
    state: "asks for several files",
    loop: step({
      state: "asked",
      faults: twoFailed,
      asked: { ...askedNow, widenFiles: ["label.sh", "search.sh", "page.sh"] },
    }),
    inbox: inbox([
      {
        ...question,
        options: [{ key: "widen", label: "Also let it change" }, ...question.options],
        raisedAt: `${now}:00Z`,
      },
    ]),
    lines: [
      work,
      sentence,
      ...twoFailedLines,
      "Waiting for your answer: may the fixer change 3 more files the fix needs?",
      "Answer",
    ],
  },
  {
    state: "asks something the card has no words for",
    loop: step({
      state: "asked",
      faults: twoFailed,
      asked: { ...askedNow },
    }),
    inbox: inbox([
      { ...question, options: [{ key: "drop", label: "Drop it" }], raisedAt: `${now}:00Z` },
    ]),
    lines: [
      work,
      sentence,
      ...twoFailedLines,
      "Waiting for your answer: what should happen next?",
      "Answer",
    ],
  },
  {
    state: "answered on Needs you, and not taken up yet",
    loop: step({ state: "asked", faults: twoFailed, asked: askedNow }),
    inbox: inbox([
      {
        ...question,
        raisedAt: `${now}:00Z`,
        pending: { label: "Let the main agent fix it", until: `${now}:05Z` },
      },
    ]),
    lines: [
      work,
      sentence,
      ...twoFailedLines,
      "You chose: Let the main agent fix it",
      "The main agent fixes it next",
    ],
  },
  {
    state: "picked once more",
    loop: step({ state: "asked", faults: twoFailed, asked: answeredWith("try-again") }),
    lines: [
      work,
      sentence,
      ...twoFailedLines,
      "You chose: Try once more",
      "The fixer tries again next",
    ],
  },
  {
    state: "picked more files",
    loop: step({
      state: "asked",
      faults: twoFailed,
      asked: { ...answeredWith("widen"), widenFiles: ["label.sh"] },
    }),
    lines: [
      work,
      sentence,
      ...twoFailedLines,
      "You chose: Also let it change label.sh, then try again",
      "The fixer tries again next",
    ],
  },
  {
    state: "picked an answer this app does not know",
    loop: step({ state: "asked", faults: twoFailed, asked: answeredWith("another-choice") }),
    lines: [work, sentence, ...twoFailedLines, "You answered", "The main agent carries on next"],
  },
  {
    state: "another agent chose once more",
    loop: step({ state: "asked", faults: twoFailed, asked: answeredWith("try-again", false) }),
    lines: [work, sentence, ...twoFailedLines, "The fixer tries again next"],
  },
  {
    state: "picked the agent",
    loop: step({ state: "taken-over", faults: twoFailed, asked: answeredWith("take-over") }),
    lines: [
      work,
      sentence,
      ...twoFailedLines,
      "You chose: Let the main agent fix it",
      "The main agent is fixing it",
    ],
  },
  {
    state: "trying again after the answer",
    loop: step({
      faults: [bug([...twoFailed[0]!.tries, tryOf(3, "fixing", "10:00")])],
      asked: answeredWith("try-again"),
    }),
    lines: [
      work,
      sentence,
      ...twoFailedLines,
      "You chose: Try once more",
      "Try 3, fixing now · just started",
    ],
  },
  {
    state: "stopped",
    loop: step({ state: "stopped" }),
    lines: [
      work,
      sentence,
      "Try 1, stopped",
      "The fix stopped. The main agent has to start it again.",
    ],
  },
  {
    state: "fixed, but checks failed",
    loop: step({
      state: "fixed",
      endedAt: "2026-12-05T09:58:00Z",
      gateFailedAt: `${now}:00Z`,
      faults: [bug([tryOf(1, "fixed", "09:56", "09:58")])],
    }),
    failedChecks: "Unit",
    lines: [
      work,
      sentence,
      "Try 1, fixed · 2 min",
      "Fixed, but the tests failed. The main agent needs to look into it.",
    ],
  },
  {
    state: "fixed, but unnamed checks failed",
    loop: step({
      state: "fixed",
      endedAt: "2026-12-05T09:58:00Z",
      gateFailedAt: `${now}:00Z`,
      faults: [bug([tryOf(1, "fixed", "09:56", "09:58")])],
    }),
    lines: [
      work,
      sentence,
      "Try 1, fixed · 2 min",
      "Fixed, but the checks failed. The main agent needs to look into it.",
    ],
  },
  {
    state: "review timed out",
    loop: step({
      state: "asked",
      asked: { ...askedNow, reason: "no-start" },
      faults: [bug([], { kind: "review-timed-out", text: "" })],
    }),
    inbox: inbox([]),
    lines: [
      work,
      "The review ran out of time, so nothing was checked.",
      "Another agent is deciding what to do next · under a minute",
    ],
  },
  {
    state: "stuck before any bug was found",
    loop: step({
      state: "asked",
      asked: { ...askedNow, reason: "no-start" },
      faults: [],
    }),
    inbox: inbox([{ ...question, raisedAt: `${now}:00Z` }]),
    lines: [work, "The review’s results could not be read, so the fix could not start.", ...waits],
  },
  {
    state: "a bug with code and only a title",
    loop: step({
      faults: [
        bug([tryOf(1, "fixing", "09:56")], {
          text: "`saveChoice()` drops **wrap: true** when `quantity > 1`",
        }),
      ],
    }),
    lines: [work, "saveChoice() drops wrap: true when quantity > 1", "Try 1, fixing now · 4 min"],
  },
];

it.each(CASES)("says, in order: $state", async ({ loop: value, lines, failedChecks, ...rest }) => {
  await using _phone = await phone();
  using _view = setup(rest.inbox ?? null);
  await using screen = await render(card(value, false, [], failedChecks ?? null));
  const region = screen.getByRole("region").element() as HTMLElement;
  await vi.waitFor(() =>
    expect(region.innerText.split("\n").filter((text) => text.trim() !== "")).toEqual(lines),
  );
  if (value.state !== "fixed" || value.gateFailedAt !== null) {
    const strong = [...region.querySelectorAll("strong")].at(-1)!;
    const last = lines.at(-1) === "Answer" ? lines.at(-2)! : lines.at(-1)!;
    expect(last.startsWith(strong.textContent!)).toBe(true);
    expect(strong.closest("div")!.querySelector("[data-live] svg")).not.toBeNull();
  }
  expect(region.innerText).not.toMatch(/coordinator|\brun\b|\bthe agent\b/i);
  checkFits(screen);
});

it("folds a fixed step under the name of its work", async () => {
  await using _phone = await phone();
  using _view = setup();
  const value = step({
    state: "fixed",
    startedAt: "2026-12-05T09:48:00Z",
    endedAt: "2026-12-05T09:48:20Z",
    faults: [
      bug([
        { ...tryOf(1, "failed", "09:48", "09:48") },
        { ...tryOf(2, "fixed", "09:48", "09:48") },
      ]),
    ],
  });
  await using screen = await render(card(value, true));
  const folded = screen.getByRole("button", {
    name: `${work} · Fixed on the second try · under a minute`,
    exact: true,
  });
  await folded.click();
  const region = screen.getByRole("region", { name: work }).element() as HTMLElement;
  expect(region.innerText.split("\n").filter(Boolean)).toEqual([
    sentence,
    "Try 1, still there · under a minute",
    "Try 2, fixed · under a minute",
  ]);
});

it("says in one line that the record cannot be read", async () => {
  using _view = setup();
  const { fixLoop: _fixLoop, ...data } = runCard(working).data;
  await using screen = await render(
    <AppAtomRegistryProvider>
      <DispatchRunProgressCard
        card={{ ...runCard(working), data: { ...data, unreadable: true } }}
        environmentId={environmentId}
        threadRef={{ environmentId, threadId }}
      />
    </AppAtomRegistryProvider>,
  );
  expect((screen.container as HTMLElement).innerText.trim()).toBe(
    "This run's progress can't be read, so it isn't known whether the work goes on. Ask the main agent to check.",
  );
});

it("opens the question it waits for from the keyboard and by touch", async () => {
  await using _phone = await phone();
  using _view = setup(inbox());
  await using screen = await render(card(asked, true), { router: path(threadId) });
  const answer = screen.getByRole("link", { name: "Answer", exact: true });
  await expect.element(answer).toBeVisible();
  await userEvent.keyboard("{Tab}");
  expect(document.activeElement).toBe(answer.element());
  expect(answer.element().matches(":focus-visible")).toBe(true);
  expect(getComputedStyle(answer.element()).boxShadow).not.toBe("none");
  await tap(answer.element());
  await vi.waitFor(() =>
    expect(screen.router?.state.location).toMatchObject({
      pathname: "/needs-you",
      search: { question: `${environmentId}:question` },
    }),
  );
});

it("shows the answer button apart from the card in every built-in appearance", async () => {
  using _view = setup(inbox());
  const container = document.createElement("div");
  container.className = "bg-background";
  await using screen = await render(card(asked), { container });
  const answer = screen.getByRole("link", { name: "Answer", exact: true });
  await expect.element(answer).toBeVisible();
  const button = answer.element() as HTMLElement;
  button.style.transition = "none";
  using _theme = keepTheme();
  for (const theme of ["system", ...BUILT_IN_THEME_IDS] as const) {
    for (const mode of ["light", "dark"] as const) {
      document.documentElement.classList.toggle("dark", mode === "dark");
      applyThemePalette(theme, mode);
      const layers = [container, button.closest("section")!].map(
        (element) => getComputedStyle(element).backgroundColor,
      );
      const style = getComputedStyle(button);
      const fill = luminance(...layers, style.backgroundColor);
      const text = luminance(...layers, style.backgroundColor, style.color);
      const ratio = (one: number, other: number) =>
        (Math.max(one, other) + 0.05) / (Math.min(one, other) + 0.05);
      expect(fill, `${theme} ${mode}`).not.toBe(luminance(...layers));
      expect(ratio(fill, text), `${theme} ${mode}`).toBeGreaterThanOrEqual(4.5);
    }
  }
});

it("keeps live status text readable in every built-in appearance", async () => {
  using _view = setup();
  const container = document.createElement("div");
  container.className = "bg-background";
  await using screen = await render(card(working), { container });
  const region = screen.getByRole("region", { name: "Ticket page" }).element();
  const current = region.querySelector("strong")!;
  using _theme = keepTheme();
  const root = document.documentElement;
  for (const theme of ["system", ...BUILT_IN_THEME_IDS] as const) {
    for (const mode of ["light", "dark"] as const) {
      root.classList.toggle("dark", mode === "dark");
      applyThemePalette(theme, mode);
      const style = getComputedStyle(region);
      const background = getComputedStyle(container).backgroundColor;

      const cardLight = luminance(background, style.backgroundColor);
      const textLight = luminance(
        background,
        style.backgroundColor,
        getComputedStyle(current).color,
      );
      const ratio =
        (Math.max(cardLight, textLight) + 0.05) / (Math.min(cardLight, textLight) + 0.05);
      expect(ratio, theme + " " + mode).toBeGreaterThanOrEqual(4.5);
      const hasEdge = theme === "t3-chat" && mode === "dark";
      expect(style.outlineStyle, theme + " " + mode).toBe(hasEdge ? "solid" : "none");
      if (hasEdge) {
        expect(style.outlineWidth).toBe("1px");
        expect(
          (luminance(background, style.outlineColor) + 0.05) / (cardLight + 0.05),
        ).toBeGreaterThanOrEqual(1.4);
      }
    }
  }
});

it("says another agent decides once the person's list is read without the question", async () => {
  using _view = setup(inbox([]));
  await using screen = await render(card(asked));
  await expect
    .element(screen.getByText("Another agent is deciding what to do next · 2 min", { exact: true }))
    .toBeVisible();
  expect(screen.getByRole("link").elements()).toEqual([]);
});

it.each([
  ["loading", null],
  ["missing", "missing"],
  ["failed", "failed"],
  ["unknown", { ...inbox(), asOf: null }],
] as const)("does not say who decides while the question list is %s", async (_name, result) => {
  using view = setup(result);
  await using screen = await render(card(asked));
  await expect
    .element(screen.getByText("The fix is waiting for a decision · 2 min", { exact: true }))
    .toBeVisible();
  expect(screen.getByRole("link").elements()).toEqual([]);
  await vi.waitFor(() => expect(view.subscribe).toHaveBeenCalledWith({}));
});

it("says the fix is stuck when no question could be raised", async () => {
  using _view = setup(inbox([]));
  await using screen = await render(card({ ...asked, asked: { ...asked.asked!, decision: null } }));
  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent("The fix is stuck. The main agent has to decide what to do next.");
  expect(screen.container.textContent).not.toContain("Another agent");
  expect(screen.getByRole("link").elements()).toEqual([]);
});

it("keeps Answer on a question past its deadline", async () => {
  using _view = setup({ ...inbox([]), parked: [{ ...question, parkedAt: askedAt }] });
  await using screen = await render(card(asked));
  await expect.element(screen.getByRole("link", { name: "Answer" })).toBeVisible();
  expect(screen.container.textContent).not.toContain("Another agent");
});

const DISPATCH_WORDS = "its review has no answer: the reviewer settled as deadline";

it.each([
  ["review-timed-out", "The review ran out of time, so nothing was checked."],
  ["work-timed-out", "The work ran out of time."],
  ["work-cut-off", "The work stopped before it finished."],
  ["work-not-started", "The work could not start."],
  ["work-spend-limit", "The work reached its spending limit."],
  ["work-no-changes", "The work ended without changing anything."],
  ["unknown", "Something went wrong in this step, and its details could not be read."],
  [
    "a-kind-of-a-newer-server",
    "Something went wrong in this step, and its details could not be read.",
  ],
  [undefined, "Something went wrong in this step, and its details could not be read."],
])("says what stopped it in plain words for %s", async (kind, sentence) => {
  using _view = setup(inbox([{ ...question, why: DISPATCH_WORDS }]));
  const { kind: _kind, ...fault } = asked.faults[0]!;
  const value = {
    ...asked,
    asked: { ...asked.asked!, reason: "no-start" },
    faults: [{ ...fault, ...(kind && { kind }), text: DISPATCH_WORDS, tries: [] }],
  };
  await using screen = await render(card(value));
  await expect.element(screen.getByText(sentence, { exact: true })).toBeVisible();
  await expect.element(screen.getByRole("link", { name: "Answer" })).toBeVisible();
  expect(screen.container.textContent).not.toContain("its review");
  expect(screen.container.textContent).not.toMatch(/Try \d|still there/);
  expect(screen.container.querySelector("ol")).toBeNull();
});

it("does not say a problem is still there when none was named", async () => {
  using _view = setup(inbox());
  const value = {
    ...asked,
    asked: { ...asked.asked!, reason: "two-failed" },
    faults: [{ ...asked.faults[0]!, kind: "review-failed", text: "" }],
  };
  await using screen = await render(card(value));
  await expect.element(screen.getByText("Try 2, not fixed · 2 min")).toBeVisible();
  expect(screen.container.textContent).not.toContain("still there");
});

it.each([
  [["a.ts", "b.ts", "c.ts"], "You chose: Also let it change 3 more files, then try again"],
  [[`${"long-".repeat(14)}name.ts`], "You chose: Also let it change one more file, then try again"],
])("counts the files of a pick too long to name", async (widenFiles, label) => {
  using _view = setup();
  const value = {
    ...asked,
    asked: {
      ...asked.asked!,
      widenFiles,
      answer: { at: "2026-12-05T09:59:30Z", choice: "widen", byPerson: true },
    },
  };
  await using screen = await render(card(value));
  await expect.element(screen.getByText(label, { exact: true })).toBeVisible();
});

it.each([
  ["try-again", "You chose: Try once more"],
  ["take-over", "You chose: Let the main agent fix it"],
  ["widen", "You chose: Also let it change api/src/index.ts and web/src/index.ts, then try again"],
  ["another-choice", "You answered"],
] as const)("shows %s before the next try", async (choice, label) => {
  await using _phone = await phone();
  using _view = setup();
  const value = loop({
    asked: {
      at: askedAt,
      decision,
      ...(choice === "widen" ? { widenFiles: ["api/src/index.ts", "web/src/index.ts"] } : {}),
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
  const [first, picked, next] = screen.getByRole("listitem").elements();
  const connectorEnd = (element: Element) =>
    element.getBoundingClientRect().bottom -
    parseFloat(getComputedStyle(element, "::after").bottom);
  expect(connectorEnd(first!)).toBeCloseTo(picked!.getBoundingClientRect().top, 1);
  expect(connectorEnd(picked!)).toBeCloseTo(next!.getBoundingClientRect().top, 1);
  expect(getComputedStyle(picked!, "::after").top).toBe("0px");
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
  const summary = screen.getByRole("button", {
    name: `${longTitle} · Step 3 of 7 · Fixed on the second try · 12 min`,
  });
  await expect.element(summary).toHaveAttribute("aria-expanded", "false");
  expect(summary.element().querySelector(".lucide-check.text-success-foreground")).not.toBeNull();
  expect(screen.getByRole("list").elements()).toEqual([]);
  await tap(summary.element());
  await expect.element(summary).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText("Try 2, fixed · 4 min")).toBeVisible();
  expect(screen.getByText("Step 3 of 7", { exact: true }).elements()).toEqual([]);
  expect(screen.container.getAnimations({ subtree: true })).toEqual([]);
  checkFits(screen);
  await tap(summary.element());
  await expect.element(summary).toHaveAttribute("aria-expanded", "false");
  expect(screen.getByRole("list").elements()).toEqual([]);
  expect(screen.container.querySelector("time")).toBeNull();
});

it("folds an old gate failure once a newer run of the same part passes", async () => {
  await using _phone = await phone();
  using _view = setup();
  const old = { ...fixed, gateFailedAt: "2026-12-05T10:01:00Z" };
  const later = runCard(fixed);
  const passed = {
    ...later,
    id: "dispatch.runProgress:ticket-later",
    data: { ...later.data, runId: "later", outcome: "passed", startedAt: "2026-12-05T10:02:00Z" },
  } as const;
  await using screen = await render(card(old, true));
  const gateFailure = screen
    .getByText("Fixed, but the checks failed. The main agent needs to look into it.", {
      exact: true,
    })
    .last();
  await expect.element(gateFailure).toBeVisible();
  await screen.rerender(card(old, true, [passed]));
  const folded = screen.getByRole("button").element();
  expect(folded.getAttribute("aria-expanded")).toBe("false");
  expect(folded.querySelector(".lucide-chevron-down")).not.toBeNull();
  expect(screen.getByRole("list").elements()).toEqual([]);
  await tap(folded);
  await expect.element(gateFailure).toBeVisible();
});

it.each([
  {
    locale: "en",
    reason: "evidence:test-run, Unit",
    status: "Fixed, but the tests failed. The main agent needs to look into it.",
  },
  {
    locale: "en",
    reason:
      "private:check, Executor, Integration, evidence:design, Test review, Ownership, Contract, Review",
    status:
      "Fixed, but the implementation check, the integration tests, the design check, the test review, the check for allowed file changes, the check that the code matches the plan, the code review, and another check failed. The main agent needs to look into it.",
  },
  {
    locale: "en",
    reason: "Precheck, Commit identity, test-policy, evidence:e2e, planted-bug, planted-bug-branch",
    status:
      "Fixed, but the initial check, the commit author check, the check for changes to the test rules, the end-to-end tests, and the check that tests catch bugs failed. The main agent needs to look into it.",
  },
  {
    locale: "en",
    reason: "private:check, another:internal-check",
    status: "Fixed, but a check failed. The main agent needs to look into it.",
  },
  {
    locale: "es",
    reason: "evidence:test-run, Unit, Design",
    status:
      "Corregido, pero hubo fallos en las pruebas y la revisión de diseño. El agente principal debe revisar la causa.",
  },
  {
    locale: "pt-BR",
    reason: "Unit, Design",
    status:
      "Corrigido, mas houve falhas nas verificações (os testes e a revisão do design). O agente principal precisa investigar a causa.",
  },
] as const)(
  "describes failed checks in plain language ($locale, $reason)",
  async ({ locale, reason, status }) => {
    await using _phone = await phone();
    using _view = setup();
    const value = runCard({ ...fixed, gateFailedAt: "2026-12-05T10:01:00Z" }, reason);
    await using screen = await render(
      <AppAtomRegistryProvider>
        <DispatchRunProgressCard
          card={value}
          environmentId={environmentId}
          threadRef={{ environmentId, threadId }}
        />
      </AppAtomRegistryProvider>,
      { locale },
    );
    expect(screen.getByRole("status").element().textContent).toBe(status);
    await expect.element(screen.getByText(status, { exact: true }).last()).toBeVisible();
    checkFits(screen);
  },
);

it.each([
  ["fr", "Corrigé à la 4e tentative"],
  ["ru", "Исправлено на 4-й попытке"],
] as const)("uses a natural ordinal for the fourth try in %s", async (locale, label) => {
  using _view = setup();
  const value = {
    ...fixed,
    faults: [
      {
        ...fixed.faults[0]!,
        tries: [attempt({ number: 4, state: "fixed", endedAt: fixed.endedAt })],
      },
    ],
  };
  await using screen = await render(card(value, true), { locale });
  await expect.element(screen.getByRole("button", { name: new RegExp(label) })).toBeVisible();
});

it.each([
  [
    "es",
    asked,
    "Otro agente está decidiendo qué hacer ahora",
    "Otro agente está decidiendo qué hacer ahora · 2 min",
  ],
  [
    "sv",
    loop({ state: "stopped" }),
    "Rättningen avbröts. Huvudagenten måste starta den igen.",
    "Rättningen avbröts. Huvudagenten måste starta den igen.",
  ],
] as const)("states who did what in %s", async (locale, value, status, visible) => {
  using _view = setup(inbox([]));
  await using screen = await render(card(value), { locale });
  await expect.poll(() => screen.getByRole("status").element().textContent).toBe(status);
  await expect.element(screen.getByText(visible, { exact: true }).last()).toBeVisible();
});

it("announces every bug being fixed and heads each with its own work", async () => {
  await using _phone = await phone();
  using _view = setup();
  const faults = [
    { ...asked.faults[0]!, tries: [attempt({ number: 1, state: "fixing" })] },
    {
      taskId: "search",
      task: "Search",
      kind: "finding",
      text: "Filters reset",
      tries: [attempt({ number: 1, state: "fixing" })],
    },
  ];
  const value = loop({ faults, step: 1, stepsTotal: 1, title: "Ticket page" });
  await using screen = await render(card(value));
  const headings = () =>
    screen
      .getByRole("heading")
      .elements()
      .map((entry) => entry.textContent);
  expect(headings()).toEqual(["Ticket page", "Search"]);
  const status = screen.getByRole("status");
  expect(status.element().textContent).toBe(
    "Ticket page · Try 1, fixing now · Search · Try 1, fixing now",
  );
  checkFits(screen);
  await screen.rerender(
    card({
      ...value,
      faults: [
        { ...faults[0]!, tries: [attempt({ number: 1, state: "fixed", endedAt: askedAt })] },
        faults[1]!,
      ],
    }),
  );
  expect(headings()).toEqual(["Ticket page", "Search"]);
  expect(status.element().textContent).toBe("Search · Try 1, fixing now");
});

it("announces a changed try or moment once without reading the passing minutes", async () => {
  using _view = setup(inbox([]));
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
  // The list is first asked for once the fix waits on an answer.
  await expect
    .poll(() => changes)
    .toEqual([
      "Try 2, reviewer checking",
      "The fix is waiting for a decision",
      "Another agent is deciding what to do next",
    ]);
});
