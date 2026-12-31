import { NodeId, PlanId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { ChiefError } from "@t3tools/contracts/chief";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type {
  PlanCheckState,
  PlanEstimate,
  PlanStartInput,
  PlanStopInput,
} from "@t3tools/contracts/planCheck";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";

import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";

import { __setClientSettingsForTests, getClientSettings } from "~/hooks/useSettings";
import {
  answerRpc,
  dropConnection,
  ENVIRONMENT_ID,
  installFakeDriver,
  installFakeEnvironment,
  threadWithHistory,
  type FakeThread,
} from "../../../test/fakeEnvironment";

await installFakeDriver();
const { finishTestAfter, openApp } = await import("../../../test/openApp");
const { appAtomRegistry } = await import("~/rpc/atomRegistry");

const threadId = ThreadId.make("thread-plan");

type Part = NonNullable<PlanEstimate["parts"]>[number];

const step = (id: string, name: string, model: string | null, from: number, to: number) => ({
  id,
  name,
  wave: 1,
  tier: "standard",
  engine: model === null ? null : "claude",
  model,
  dependsOn: [],
  startMinute: from,
  endMinute: to,
  dollars: 1,
});
const part = (id: string, name: string, steps: Part["steps"]): Part => ({
  id,
  name,
  repo: "rucode",
  wave: 1,
  phases: steps.length,
  modelMinutes: 360,
  startMinute: 0,
  endMinute: 360,
  dollars: 52,
  steps,
});

const estimate: PlanEstimate = {
  v: 1,
  type: "plan-estimate",
  likelyMinutes: 360,
  dollars: { low: 40, likely: 52, high: 90, basis: "history", samples: 4 },
  finish: {
    likelyAt: "2099-03-02T12:00:00Z",
    lateAt: "2099-03-02T15:00:00Z",
    basis: "history",
    text: "that afternoon",
  },
  parts: [
    part("search", "Search", [
      step("1", "Index the messages", "claude-opus-5-6", 0, 156),
      step("2", "Results on the web", "claude-sonnet-5-6", 36, 204),
      step("3", "Final check", null, 312, 360),
    ]),
  ],
};

const planState = (overrides: Partial<PlanCheckState> = {}): PlanCheckState => ({
  threadId,
  planKey: "key-1",
  title: "Search across every chat",
  estimate,
  stale: false,
  check: { id: "", state: "none", startedAt: null, endedAt: null },
  start: { state: "idle", choices: [] },
  ...overrides,
});

const checked = (items: NonNullable<PlanEstimate["check"]>["items"]) =>
  planState({
    check: { id: "c1", state: "checked", startedAt: null, endedAt: null },
    estimate: {
      ...estimate,
      check: {
        id: "c1",
        at: "2026-01-01T00:00:00Z",
        model: "claude-haiku-5-5",
        before: { likelyMinutes: 660, highMinutes: 900, dollarsLikely: 80, dollarsHigh: 120 },
        items,
      },
    },
  });

const item = (finding: string, savesMinutes: number | null, savesDollars: number | null) => ({
  outcome: "applied" as const,
  finding: `${finding} (finding)`,
  change: finding,
  why: null,
  savesMinutes,
  savesDollars,
});

const choiceNeeds = (suggested: string | null): PlanEstimate["needs"] => [
  {
    key: "settled",
    part: "search",
    kind: "decide",
    text: "Include settled chats",
    why: "",
    atMinute: 0,
    options: [
      { key: "y", label: "Yes" },
      { key: "n", label: "No" },
    ],
    suggested,
  },
];

const AT = DateTime.makeUnsafe("2026-03-17T19:12:30.000Z");

const PLAN_TEXT = "# Search across every chat\n\nThe plan in words.";

/** A chat with one proposal per turn, as the server records them: a timeline item and a plan. */
function planThread(proposals: ReadonlyArray<string>): FakeThread {
  const thread = threadWithHistory(threadId, proposals.length);
  const plans = proposals.map((markdown, turn) => ({
    id: PlanId.make(`plan-${turn}`),
    threadId,
    runId: RunId.make(`${threadId}-run-${turn}`),
    nodeId: NodeId.make(`plan-node-${turn}`),
    kind: "proposed_plan" as const,
    status: "active" as const,
    markdown,
  }));
  const messages = plans.map(
    (plan, turn) =>
      ({
        id: TurnItemId.make(`plan-item-${turn}`),
        threadId,
        runId: plan.runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 10 + turn,
        status: "completed",
        title: null,
        startedAt: AT,
        completedAt: AT,
        updatedAt: AT,
        type: "proposed_plan",
        planId: plan.id,
        markdown: plan.markdown,
        streaming: false,
      }) satisfies OrchestrationV2TurnItem,
  );
  return { ...thread, items: [...thread.items, ...messages], plans };
}

/** The app on a chat with a plan message, its server answering the plan methods. */
async function openPlan(
  first: PlanCheckState | null,
  options: {
    readonly refuse?: boolean;
    /** Holds the refusal back until it resolves. */
    readonly hold?: Promise<void>;
    readonly cards?: ReadonlyArray<unknown>;
    readonly proposals?: ReadonlyArray<string>;
  } = {},
) {
  const stack = new AsyncDisposableStack();
  finishTestAfter(stack);
  appAtomRegistry.reset();
  stack.defer(() => appAtomRegistry.reset());
  let latest = first;
  let subscriber: Queue.Queue<PlanCheckState | null, Cause.Done> | null = null;
  const updates = Stream.callback<PlanCheckState | null>((queue) =>
    Effect.sync(() => {
      subscriber = queue;
      Queue.offerUnsafe(queue, latest);
    }),
  );
  const push = (state: PlanCheckState | null) => {
    latest = state;
    if (subscriber) Queue.offerUnsafe(subscriber, state);
  };
  const started: PlanStartInput[] = [];
  const stopped: PlanStopInput[] = [];
  stack.use(installFakeEnvironment([planThread(options.proposals ?? [PLAN_TEXT])]));
  stack.use(answerRpc(WS_METHODS.plansSubscribe, () => updates));
  stack.use(
    answerRpc(WS_METHODS.plansStart, (input: PlanStartInput) => {
      started.push(input);
      const refusal = Effect.fail(
        new ChiefError({ reason: "plan-changed", detail: "server text" }),
      );
      const { hold } = options;
      if (hold) return Effect.promise(() => hold).pipe(Effect.andThen(refusal));
      return options.refuse ? refusal : Effect.succeed(planState());
    }),
  );
  stack.use(
    answerRpc(WS_METHODS.plansStop, (input: PlanStopInput) => {
      stopped.push(input);
      return Effect.succeed(planState());
    }),
  );
  if (options.cards) {
    stack.use(
      answerRpc(WS_METHODS.pluginCardsSubscribeThread, () =>
        Stream.concat(Stream.succeed({ threadId, cards: options.cards }), Stream.never),
      ),
    );
  }
  stack.use(await openApp(`/${ENVIRONMENT_ID}/${threadId}`));
  return { push, started, stopped, [Symbol.asyncDispose]: () => stack.disposeAsync() };
}

const figures = () => document.querySelector('[data-slot="plan-figures"]')?.textContent ?? "";
const bars = () =>
  [...document.querySelectorAll('[data-slot="plan-bar"]')].map((bar) => bar.textContent);
const startButton = () => page.getByRole("button", { name: "Start", exact: true });
const shown = (text: string) => expect.element(page.getByText(text, { exact: true }));

it("leads with the finish range, active hours and dollars", async () => {
  await using _app = await openPlan(planState());

  await shown("$52").toBeVisible();
  expect(figures()).toMatch(/^Finishes .+ – .+6 h·\$52$/);
});

it("leaves out what the estimate does not say", async () => {
  await using _app = await openPlan(
    planState({ estimate: { v: 1, type: "plan-estimate", likelyMinutes: 360 } }),
  );

  await shown("6 h").toBeVisible();
  expect(figures()).toBe("6 h");
  expect(bars()).toEqual([]);
});

it("draws one bar per step of a one-part plan, each with its own model", async () => {
  await using _app = await openPlan(planState());

  await shown("$52").toBeVisible();
  // Each bar writes its model twice: beside the name on a phone and inside the bar elsewhere.
  expect(bars()).toEqual([
    "Index the messagesOpusOpus",
    "Results on the webSonnetSonnet",
    "Final check",
  ]);
});

it("shows the moments the person is needed", async () => {
  await using _app = await openPlan(
    planState({
      estimate: {
        ...estimate,
        needs: [
          {
            key: "k",
            part: "search",
            kind: "do",
            text: "Add the signing key",
            why: "",
            atMinute: 120,
          },
        ],
      },
    }),
  );

  await expect.element(page.getByText("Add the signing key")).toBeVisible();
  await expect.element(page.getByText("After 2 h")).toBeVisible();
  await expect.element(page.getByText("Try it")).toBeVisible();
});

it("sets the figures from before the check beside the new ones and lists each change", async () => {
  await using _app = await openPlan(
    checked([
      item("Web page built alongside the index", 180, null),
      item("Screens on Sonnet, not Opus", 60, 28),
      {
        outcome: "kept",
        finding: "Merge the last two steps",
        change: null,
        why: "They touch the same file",
        savesMinutes: 30,
        savesDollars: 2,
      },
    ]),
  );

  await expect.element(page.getByText("was 11 h, $80")).toBeVisible();
  expect(figures()).toContain("6 h·$52");
  await page.getByRole("button", { name: /Checked for time and cost/ }).click();
  await expect.element(page.getByText("about 3 h less")).toBeVisible();
  await expect.element(page.getByText("about 1 h and $28 less")).toBeVisible();
  await expect.element(page.getByText("They touch the same file")).toBeVisible();
  await expect.element(page.getByText("Kept")).toBeVisible();
  expect(document.body.textContent).not.toContain("about 30 min");
});

it("says so when the check changed nothing", async () => {
  await using _app = await openPlan(checked([]));

  await expect.element(page.getByText("Nothing to change")).toBeVisible();
  expect(document.body.textContent).not.toContain("was 11 h");
});

it("never says checked when the estimate records no check", async () => {
  await using _app = await openPlan(
    planState({ check: { id: "c1", state: "checked", startedAt: null, endedAt: null } }),
  );

  await shown("$52").toBeVisible();
  expect(document.body.textContent).not.toContain("Checked for time and cost");
});

it("sends the switched pick with Start", async () => {
  await using app = await openPlan(
    planState({ estimate: { ...estimate, needs: choiceNeeds("y") } }),
  );

  const toggle = page.getByRole("switch", { name: "Include settled chats" });
  await expect.element(toggle).toBeChecked();
  await toggle.click();
  await startButton().click();

  await expect.element(startButton()).toBeEnabled();
  expect(app.started).toEqual([
    { threadId, planKey: "key-1", choices: [{ text: "Include settled chats", label: "No" }] },
  ]);
});

it("blocks Start and names an undecided choice until it is picked", async () => {
  await using _app = await openPlan(
    planState({ estimate: { ...estimate, needs: choiceNeeds(null) } }),
  );

  await expect.element(startButton()).toBeDisabled();
  await shown("Include settled chats").toBeVisible();
  const choice = page.getByRole("combobox", { name: "Include settled chats" });
  await expect.element(choice).toHaveTextContent("Choose");
  await choice.click();
  await page.getByRole("option", { name: "No" }).click();
  await expect.element(startButton()).toBeEnabled();
});

it("keeps Start pressable while checking, holds it, and lets Stop clear it", async () => {
  const running = { id: "c1", state: "running" as const, startedAt: null, endedAt: null };
  await using app = await openPlan(planState({ check: running }));

  await shown("Checking time and cost").toBeVisible();
  await startButton().click();
  app.push(planState({ check: running, start: { state: "held", choices: [] } }));
  await shown("Starts after the check").toBeVisible();
  expect(app.started).toHaveLength(1);
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  app.push(planState({ check: { ...running, state: "failed" } }));
  await shown("Check failed").toBeVisible();
  expect(app.stopped).toEqual([{ threadId, planKey: "key-1" }]);
});

it("shows the new plan and the reason when Start is refused", async () => {
  await using app = await openPlan(planState(), { refuse: true });

  await startButton().click();
  await expect
    .element(page.getByRole("alert").filter({ hasText: "The plan changed" }))
    .toHaveTextContent("The plan changed. Look again before starting.");
  app.push(planState({ planKey: "key-2", estimate: { ...estimate, likelyMinutes: 480 } }));

  await shown("8 h").toBeVisible();
  await shown("The plan changed. Look again before starting.").toBeVisible();
});

it("keeps the last values and disables Start while its server is offline", async () => {
  await using _app = await openPlan(planState());

  await expect.element(startButton()).toBeEnabled();
  using _offline = await dropConnection();

  await shown("Offline").toBeVisible();
  await expect.element(startButton()).toBeDisabled();
  expect(figures()).toContain("6 h·$52");
});

const dispatchCard = (
  overrides: {
    readonly task?: string;
    readonly status?: string;
    readonly steps?: ReadonlyArray<string>;
  } = {},
) => {
  const task = overrides.task ?? "search";
  return {
    id: `card-${task}`,
    kind: "dispatch.plan",
    threadId,
    placement: { type: "time", at: "2026-03-17T19:12:31.000Z" },
    updatedAt: "2026-03-17T19:12:31.000Z",
    actions: [
      { id: "request-changes", label: "Request changes", type: "message", message: "Change it" },
      { id: "approve", label: "Approve", type: "message", message: "Go" },
    ],
    data: {
      task,
      specPath: `/repo/.claude/plans/${task}.md`,
      dir: "/repo",
      status: overrides.status ?? "draft",
      wave: { current: 0, total: 1 },
      phases: (overrides.steps ?? ["Index the messages", "Results on the web", "Final check"]).map(
        (name, index) => ({
          id: String(index + 1),
          name,
          wave: 1,
          tier: "standard",
          status: "pending",
          risk: false,
        }),
      ),
      initiative: null,
      part: null,
    },
  } as const;
};

const planRegion = () => page.getByRole("region", { name: "Plan" });
const button = (name: string) => page.getByRole("button", { name, exact: true });
const starts = () => startButton().elements().length;

it("gives a dispatch plan card the estimate in place of its own Approve", async () => {
  await using _app = await openPlan(planState(), { cards: [dispatchCard()] });

  // The plan message and the dispatch card both belong to the one plan.
  await expect.element(planRegion()).toBeVisible();
  await expect.element(planRegion().getByText("$52", { exact: true })).toBeVisible();
  await expect.element(button("Approve")).not.toBeInTheDocument();
});

it("keeps Request changes on an estimated draft until its Start is pressed", async () => {
  await using app = await openPlan(planState(), { cards: [dispatchCard()] });

  await expect.element(planRegion().getByText("$52", { exact: true })).toBeVisible();
  await expect.element(button("Request changes")).toBeVisible();
  await expect.element(button("Approve")).not.toBeInTheDocument();

  app.push(planState({ start: { state: "held", choices: [] } }));
  await expect.element(button("Request changes")).not.toBeInTheDocument();
});

it("offers no Start on a plan card that is past draft", async () => {
  await using _app = await openPlan(planState(), {
    proposals: ["# Something else"],
    cards: [dispatchCard({ status: "completed" })],
  });

  await expect.element(planRegion().getByText("Final check")).toBeVisible();
  await expect.element(startButton()).not.toBeInTheDocument();
});

it("offers Start only on the newest of two proposals with one title", async () => {
  await using _app = await openPlan(planState(), {
    proposals: [
      "# Search across every chat\n\nIndex only the titles.",
      "# Search across every chat\n\nIndex every message.",
    ],
  });

  await shown("Index only the titles.").toBeVisible();
  await shown("$52").toBeVisible();
  expect(starts()).toBe(1);
  await expect.element(page.getByText("Index every message.")).not.toBeInTheDocument();
});

const twoParts: PlanEstimate = {
  ...estimate,
  parts: [
    part("web", "Web", [step("1", "Page", "claude-sonnet-5-5", 0, 100)]),
    part("server", "Server", [step("1", "Route", "claude-sonnet-5-6", 0, 100)]),
  ],
};

it("offers no Start on a part's own card when Start would approve every part", async () => {
  await using _app = await openPlan(planState({ estimate: twoParts, title: "Web" }), {
    proposals: ["# Web\n\nThe page, after the Server work."],
    cards: [
      dispatchCard({ task: "web", steps: ["Page"] }),
      dispatchCard({ task: "server", steps: ["Route"] }),
    ],
  });

  await shown("The page, after the Server work.").toBeVisible();
  await expect.element(planRegion().first().getByText("Page")).toBeVisible();
  await expect.element(startButton()).not.toBeInTheDocument();
});

it("says that Start covers the whole plan when the plan has parts", async () => {
  await using _app = await openPlan(planState({ estimate: twoParts }), {
    cards: [dispatchCard({ task: "web", steps: ["Page"] })],
  });

  await shown("Whole plan: Search across every chat").toBeVisible();
  expect(starts()).toBe(1);
});

it("shows the version when two models of one family would read alike", async () => {
  await using _app = await openPlan(
    planState({
      estimate: {
        ...estimate,
        parts: [
          part("web", "Web", [
            step("1", "a", "claude-sonnet-5-5", 0, 100),
            step("2", "b", "claude-sonnet-5-6", 0, 100),
          ]),
          part("phone", "Phone", [step("1", "c", "claude-opus-5-6", 0, 100)]),
        ],
      },
    }),
  );

  await shown("$52").toBeVisible();
  expect(bars()).toEqual(["WebSonnet 5.5, Sonnet 5.6Sonnet 5.5, Sonnet 5.6", "PhoneOpusOpus"]);
});

it("keeps both ends of a finish range that runs from noon to two", async () => {
  const previous = getClientSettings();
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, timestampFormat: "12-hour" });
  try {
    await using _app = await openPlan(
      planState({
        estimate: {
          ...estimate,
          finish: {
            likelyAt: new Date(2099, 2, 2, 12, 0).toISOString(),
            lateAt: new Date(2099, 2, 2, 14, 0).toISOString(),
            basis: "history",
            text: "early afternoon",
          },
        },
      }),
    );

    await shown("$52").toBeVisible();
    expect(figures()).toMatch(/12:00\sPM – 2:00\sPM/);
  } finally {
    __setClientSettingsForTests(previous);
  }
});

it.each([
  { name: "another title", estimated: estimate },
  { name: "another title and no parts", estimated: { ...estimate, parts: [] } },
])("drops Start when the chat's plan becomes one with $name", async ({ estimated }) => {
  await using app = await openPlan(planState({ estimate: estimated }));
  await expect.element(startButton()).toBeEnabled();

  app.push(planState({ planKey: "key-2", title: "Billing", estimate: estimated }));

  await shown("The plan in words.").toBeVisible();
  await expect.element(startButton()).not.toBeInTheDocument();
});

const archived: PlanEstimate["needs"] = choiceNeeds(null)!.map((need) => ({
  ...need,
  text: "Include archived chats",
}));

it.each([
  { name: "the plan is revised", needs: choiceNeeds(null), question: "Include settled chats" },
  { name: "the question is reworded", needs: archived, question: "Include archived chats" },
])("asks again after $name", async ({ needs, question }) => {
  await using app = await openPlan(
    planState({ estimate: { ...estimate, needs: choiceNeeds(null) } }),
  );
  await page.getByRole("combobox", { name: "Include settled chats" }).click();
  await page.getByRole("option", { name: "No" }).click();
  await expect.element(startButton()).toBeEnabled();

  app.push(planState({ planKey: "key-2", estimate: { ...estimate, needs } }));

  await expect.element(page.getByRole("combobox", { name: question })).toHaveTextContent("Choose");
  await expect.element(startButton()).toBeDisabled();
});

it("keeps the reason for a refused Start when the replacement arrives first", async () => {
  const hold = Promise.withResolvers<void>();
  await using app = await openPlan(planState(), { hold: hold.promise });

  await startButton().click();
  app.push(
    planState({
      planKey: "key-2",
      title: "Billing",
      estimate: {
        ...estimate,
        likelyMinutes: 480,
        parts: [part("billing", "Billing", [step("9", "Charge the card", null, 0, 100)])],
      },
    }),
  );
  await expect.element(startButton()).not.toBeInTheDocument();
  hold.resolve();

  await expect
    .element(page.getByRole("alert").filter({ hasText: "The plan changed" }))
    .toHaveTextContent("The plan changed. Look again before starting.");
  await shown("Billing").toBeVisible();
  await shown("8 h").toBeVisible();
  await expect.element(startButton()).not.toBeInTheDocument();
});

it("goes back to the plan's text when the estimate goes away", async () => {
  await using app = await openPlan(
    planState({ estimate: { v: 1, type: "plan-estimate", likelyMinutes: 360 } }),
  );
  await shown("6 h").toBeVisible();

  app.push(planState({ estimate: null }));

  await shown("The plan in words.").toBeVisible();
});
