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
import { cdp, page } from "vite-plus/test/browser";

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
const planningId = ThreadId.make("planning");
const start = "2026-12-05T09:48:00Z";
const askedAt = "2026-12-05T09:58:00Z";
const now = "2026-12-05T10:00";
const faultText = "x".repeat(200);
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

const widenOption = {
  key: "widen",
  label: "Also let it change watcher.ts, then try again",
} as const;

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

function card(value: DispatchFixLoop, timeline = false, otherCards: readonly PluginCard[] = []) {
  return (
    <AppAtomRegistryProvider>
      <div className="chat-content-lane px-3 pt-3">
        {timeline ? (
          <Timeline value={value} otherCards={otherCards} />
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
    const planning = app.getByRole("button", { name: "Driver for Ticket page plan", exact: true });
    await expect.element(planning).toBeVisible();
    const shortcut = planning.element().closest("[data-chat-driver-link]");
    if (width === 390) {
      expect(shortcut).not.toBeNull();
      const message = app.getByText(`Answer 0 for ${threadId}.`, { exact: true });
      await expect.element(message).toBeVisible();
      const text = document.createRange();
      text.selectNodeContents(message.element());
      expect(planning.element().getBoundingClientRect().left).toBeCloseTo(
        text.getBoundingClientRect().left,
      );
      await tap(planning.element());
    } else {
      expect(shortcut).toBeNull();
      await planning.click();
    }
    await vi.waitFor(() => expect(app.router.state.location.pathname).toBe(path(planningId)));
  },
);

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
  stack.use(setup(null, "known", true));
  stack.use(
    answerRpc(WS_METHODS.pluginCardsSubscribeThread, () =>
      Stream.concat(Stream.succeed({ threadId, cards: [runCard(working)] }), Stream.never),
    ),
  );
  const app = stack.use(await openApp(path(threadId)));
  const region = app.getByRole("region", { name: "Step 3 of 7" });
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
  const region = screen.getByRole("region", { name: "Step 3 of 7", exact: true });
  await expect.element(region.getByText("Step 3 of 7", { exact: true })).toBeVisible();
  const task = getComputedStyle(region.getByText("Ticket page", { exact: true }).element());
  const fault = getComputedStyle(region.getByText(faultText, { exact: true }).element());
  expect(parseFloat(task.fontSize)).toBeLessThan(parseFloat(fault.fontSize));
  expect(task.color).not.toBe(fault.color);
  const currentLabel = region.getByRole("listitem").last().element().querySelector("strong");
  if (state === "fixing" || state === "checking" || state === "reviewing") {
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

it("keeps live status text readable in every built-in appearance", async () => {
  using _view = setup();
  const container = document.createElement("div");
  container.className = "bg-background";
  await using screen = await render(card(working), { container });
  const region = screen.getByRole("region", { name: "Step 3 of 7" }).element();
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

it("gives the answers an edge of 3:1 on the page's colour in every built-in appearance", async () => {
  using _view = setup(inbox());
  await using screen = await render(card(asked));
  const button = screen.getByRole("button", { name: "Try once more" });
  await expect.element(button).toBeVisible();
  const close = screen.getByRole("button", { name: "Close without answering" }).element();
  expect(close.getBoundingClientRect().height).toBeGreaterThanOrEqual(28);
  const answer = button.element();
  const panel = answer.closest(".bg-background")!;
  answer.style.transition = "none";
  using _theme = keepTheme();
  for (const theme of ["system", ...BUILT_IN_THEME_IDS] as const) {
    for (const mode of ["light", "dark"] as const) {
      document.documentElement.classList.toggle("dark", mode === "dark");
      applyThemePalette(theme, mode);
      const pageColor = getComputedStyle(panel).backgroundColor;
      const { backgroundColor, borderTopColor } = getComputedStyle(answer);
      const lights = [
        luminance(pageColor),
        luminance(pageColor, backgroundColor, borderTopColor),
      ].toSorted((left, right) => left - right);
      expect((lights[1]! + 0.05) / (lights[0]! + 0.05), theme + " " + mode).toBeGreaterThanOrEqual(
        3,
      );
    }
  }
});

it.each([
  [asked, "Asked the coordinator · 2 min"],
  [
    loop({ state: "stopped" }),
    "The automatic fix stopped. The agent running this step has to restart it.",
  ],
  [loop({ state: "taken-over" }), "The main agent is fixing it"],
  [
    { ...fixed, gateFailedAt: "2026-12-05T10:01:00Z" },
    "Fixed, but the step’s checks failed. The main agent needs to look into it.",
  ],
] as const)("fits the $state moment at phone width", async (value, label) => {
  await using _phone = await phone();
  using _view = setup();
  await using screen = await render(card(value, true));
  await expect.element(screen.getByText(label, { exact: true }).first()).toBeVisible();
  expect(screen.getByRole("button").elements()).toEqual([]);
  if (value.state === "stopped") {
    expect(screen.container.querySelector("[data-live]")).toBeNull();
    const stopped = screen.getByRole("listitem").last().element();
    expect(stopped.textContent).toBe("Try 2, stopped");
    expect(stopped.querySelector(".lucide-circle-stop")).not.toBeNull();
    using _minute = vi.spyOn(minuteTick, "getSnapshot").mockReturnValue("2026-12-05T10:15");
    await screen.rerender(card(value, true));
    expect(screen.getByRole("listitem").last().element().textContent).toBe("Try 2, stopped");
    await expect.element(screen.getByText("Try 1, still there · 5 min")).toBeVisible();
  }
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

it("shows the agent's code words without their Markdown marks", async () => {
  using _view = setup();
  const value = loop({
    faults: [{ ...working.faults[0]!, text: "`saveChoice()` drops **wrap** when `quantity > 1`" }],
  });
  await using screen = await render(card(value));
  await expect
    .element(screen.getByText("saveChoice() drops wrap when quantity > 1", { exact: true }))
    .toBeVisible();
});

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

it.each(["light", "dark"])(
  "summarizes the open fault and answers from the card in %s mode",
  async (theme) => {
    await using _phone = await phone();
    using view = setup();
    const container = document.createElement("div");
    container.classList.toggle("dark", theme === "dark");
    const value = {
      ...asked,
      asked: {
        ...asked.asked!,
        reason: "outside",
        widenFiles: ["watcher.ts", "owner's notes.ts", "rename.ts"],
      },
      faults: [
        { ...asked.faults[0]!, text: "Closing a ticket leaves the list hidden" },
        {
          taskId: "search",
          task: "Search",
          kind: "finding",
          text: "Filters reset",
          tries: [attempt({ state: "fixed", endedAt: askedAt })],
        },
      ],
    };
    await using screen = await render(card(value, true), { container });
    await expect.element(screen.getByText("Asked the coordinator · 2 min")).toBeVisible();
    const region = screen.getByRole("region", { name: "Step 3 of 7" }).element();
    expect(getComputedStyle(region).borderTopWidth).toBe("0px");
    await view.push(inbox());
    await expect.element(screen.getByRole("heading", { name: "Needs your answer" })).toBeVisible();
    await expect
      .element(
        screen.getByText("The fix needs permission to change 3 more files.", { exact: true }),
      )
      .toBeVisible();
    await expect
      .element(screen.getByText("What should happen next?", { exact: true }))
      .toBeVisible();
    expect(screen.getByText(question.question, { exact: true }).elements()).toEqual([]);
    expect(
      screen.getByText("Closing a ticket leaves the list hidden", { exact: true }).elements(),
    ).toHaveLength(1);
    expect(getComputedStyle(region).borderTopWidth).toBe("0px");
    const answerButton = screen.getByRole("button", { name: "Try once more" }).element();
    expect(getComputedStyle(answerButton).borderTopColor).not.toBe("rgba(0, 0, 0, 0)");
    checkFits(screen);

    await view.push(inbox([{ ...question, options: [...question.options, widenOption] }]));
    await expect.element(screen.getByRole("button", { name: widenOption.label })).toBeVisible();
    checkFits(screen);

    await view.push(inbox([]));
    await expect.element(screen.getByText("Asked the coordinator · 2 min")).toBeVisible();
    expect(screen.getByRole("button", { name: "Try once more" }).elements()).toEqual([]);
    await view.push(inbox());

    const answered: unknown[] = [];
    using _answer = answerRpc(WS_METHODS.questionInboxAnswer, (input) => {
      answered.push(input);
      return Effect.void;
    });
    await screen.getByRole("button", { name: "Try once more" }).click();
    await vi.waitFor(() => expect(answered).toEqual([{ id: "question", optionKey: "try-again" }]));

    await tap(screen.getByRole("link", { name: "Open in Needs you" }).element());
    await vi.waitFor(() =>
      expect(screen.router?.state.location).toMatchObject({
        pathname: "/needs-you",
        search: { question: `${environmentId}:question` },
      }),
    );
  },
);

const DISPATCH_WORDS = "its review has no answer: the reviewer settled as deadline";

it.each([
  ["review-timed-out", "The review ran out of time, so nothing was checked."],
  ["work-cut-off", "The agent doing this step stopped before it finished."],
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
  await expect.element(screen.getByRole("button", { name: "Try once more" })).toBeVisible();
  expect(screen.container.textContent).not.toContain("its review");
  expect(screen.container.textContent).not.toMatch(/Try \d|still there/);
  expect(screen.container.querySelector("ol")).toBeNull();
});

it.each([
  ["two-failed", {}, null, "Try 2, still there"],
  [
    "outside",
    { widenFiles: ["watcher.ts"] },
    "The fix needs permission to change one more file.",
    "Try 2, still there",
  ],
  ["outside", {}, "The fix needs permission to change more files.", "Try 2, still there"],
  [
    "disagree",
    {},
    "The fixer and the reviewer do not agree on whether this is fixed.",
    "Try 2, still there",
  ],
  ["time", {}, "The automatic fix ran out of time.", "Try 2, still there"],
  [
    "no-start",
    {},
    "The automatic fix stopped before its last change was checked.",
    "Try 2, not checked",
  ],
  ["a-reason-of-a-newer-dispatch", {}, null, "Try 2, still there"],
])("gives its own reason for %s %j", async (reason, files, sentence, lastTry) => {
  using _view = setup(inbox([{ ...question, earlier: null, why: DISPATCH_WORDS }]));
  await using screen = await render(
    card({ ...asked, asked: { ...asked.asked!, ...files, reason } }),
  );
  const heading = screen.getByText("What should happen next?", { exact: true });
  await expect.element(heading).toBeVisible();
  expect(screen.container.textContent).toContain(lastTry);
  expect(screen.container.textContent).not.toContain("its review");
  const answers = heading.element().nextElementSibling!.querySelector("ul")!;
  expect(answers.previousElementSibling?.textContent ?? null).toBe(sentence);
});

it("says why it stopped when the review could not be read at all", async () => {
  using _view = setup(inbox());
  await using screen = await render(
    card({ ...asked, faults: [], asked: { ...asked.asked!, reason: "no-start" } }),
  );
  await expect
    .element(
      screen.getByText("The review’s results could not be read, so the fix could not start.", {
        exact: true,
      }),
    )
    .toBeVisible();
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

it("uses the unsuccessful task’s try count and keeps dispatch’s choices as written in Spanish", async () => {
  using _view = setup(inbox([{ ...question, options: [...question.options, widenOption] }]));
  const value = {
    ...asked,
    asked: { ...asked.asked!, widenFiles: ["watcher.ts"] },
    faults: [
      { ...asked.faults[0]!, tries: [attempt({ number: 1, state: "failed", endedAt: askedAt })] },
      {
        taskId: "other",
        task: "Other task",
        text: "Other fault",
        tries: [attempt({ number: 4, state: "fixed", endedAt: askedAt })],
      },
    ],
  };
  await using screen = await render(card(value), { locale: "es" });
  await expect.element(screen.getByText("¿Qué debe pasar ahora?", { exact: true })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: widenOption.label })).toBeVisible();
  await expect.element(screen.getByRole("link", { name: "Abrir en Te necesitan" })).toBeVisible();
});

it.each([
  [["a.ts", "b.ts", "c.ts"], "You picked “Also let it change 3 more files, then try again”"],
  [
    [`${"long-".repeat(14)}name.ts`],
    "You picked “Also let it change one more file, then try again”",
  ],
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
  // The loop still reads as asking until the run takes the answer up.
  expect(screen.container.textContent).not.toContain("Asked the coordinator");
  await expect
    .element(screen.getByText("The run picks up your answer next.", { exact: true }).last())
    .toBeVisible();
});

it.each([
  ["try-again", "You picked “Try once more”"],
  ["take-over", "You picked “Let the main agent fix it”"],
  [
    "widen",
    "You picked “Also let it change api/src/index.ts and web/src/index.ts, then try again”",
  ],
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
  const summary = screen.getByRole("button", { name: "Step 3 fixed on the second try · 12 min" });
  await expect.element(summary).toHaveAttribute("aria-expanded", "false");
  expect(summary.element().querySelector(".lucide-check.text-success")).not.toBeNull();
  expect(screen.getByRole("list").elements()).toEqual([]);
  await tap(summary.element());
  await expect.element(summary).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText("Try 2, fixed · 4 min")).toBeVisible();
  expect(screen.getByText("Step 3 of 7", { exact: true }).elements()).toEqual([]);
  await expect.element(screen.getByText("Ticket page", { exact: true })).toBeVisible();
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
    .getByText("Fixed, but the step’s checks failed. The main agent needs to look into it.", {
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
      "La corrección está hecha, pero hubo fallos en las pruebas y la revisión de diseño. El agente principal debe revisar la causa.",
  },
  {
    locale: "pt-BR",
    reason: "Unit, Design",
    status:
      "A correção foi feita, mas houve falhas nas verificações (os testes e a revisão do design). O agente principal precisa investigar a causa.",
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
  ["fr", "Étape 3 corrigée à la 4e tentative"],
  ["ru", "Шаг 3 исправлен на 4-й попытке"],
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
  ["es", asked, "Se consultó al coordinador", "Se consultó al coordinador · 2 min"],
  [
    "sv",
    loop({ state: "stopped" }),
    "Den automatiska rättningen avbröts. Agenten som kör det här steget måste starta om den.",
    "Den automatiska rättningen avbröts. Agenten som kör det här steget måste starta om den.",
  ],
] as const)("states who did what in %s", async (locale, value, status, visible) => {
  using _view = setup();
  await using screen = await render(card(value), { locale });
  expect(screen.getByRole("status").element().textContent).toBe(status);
  await expect.element(screen.getByText(visible, { exact: true }).last()).toBeVisible();
});

it("renders each fault with its own task name and ordered trail", async () => {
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
  const region = screen.getByRole("region", { name: "Step 1 of 1", exact: true });
  await expect.element(region.getByText("Step 1 of 1", { exact: true })).toBeVisible();
  expect(screen.getByRole("progressbar").elements()).toEqual([]);
  expect(
    screen
      .getByRole("list")
      .elements()
      .map((entry) => [
        [...(entry.previousElementSibling?.children ?? [])].map((child) => child.textContent),
        entry.textContent,
      ]),
  ).toEqual([
    [["Ticket page", faultText], "Try 1, fixing now · 4 min"],
    [["Search", "Filters reset"], "Try 1, fixing now · 4 min"],
  ]);
  const task = getComputedStyle(screen.getByText("Search", { exact: true }).element());
  const fault = getComputedStyle(screen.getByText("Filters reset", { exact: true }).element());
  expect(parseFloat(task.fontSize)).toBeLessThan(parseFloat(fault.fontSize));
  expect(task.color).not.toBe(fault.color);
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
  await expect.element(region.getByText("Step 1 of 1", { exact: true })).toBeVisible();
  expect(status.element().textContent).toBe("Search · Try 1, fixing now");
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
    await screen.rerender(card({ ...asked, stepsTotal: total }));
    expect(
      bar.querySelector('[data-step-state="current"]')?.classList.contains("bg-info-foreground/65"),
    ).toBe(true);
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
