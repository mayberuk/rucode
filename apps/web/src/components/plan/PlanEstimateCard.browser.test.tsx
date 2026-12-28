import {
  ChiefError,
  type OrchestrationV2TurnItem,
  PlanId,
  type PlanCheckState,
  type PlanEstimate,
  type PlanStartInput,
  type PlanStopInput,
  RunId,
  ThreadId,
  TurnItemId,
  WS_METHODS,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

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

function planThread(): FakeThread {
  const thread = threadWithHistory(threadId, 1);
  const message = {
    id: TurnItemId.make("plan-item"),
    threadId,
    runId: RunId.make(`${threadId}-run-0`),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 10,
    status: "completed",
    title: null,
    startedAt: AT,
    completedAt: AT,
    updatedAt: AT,
    type: "proposed_plan",
    planId: PlanId.make("plan"),
    markdown: "# Search across every chat\n\nThe plan in words.",
    streaming: false,
  } satisfies OrchestrationV2TurnItem;
  return { ...thread, items: [...thread.items, message] };
}

/** The app on a chat with a plan message, its server answering the plan methods. */
async function openPlan(
  first: PlanCheckState | null,
  options: { readonly refuse?: boolean; readonly cards?: ReadonlyArray<unknown> } = {},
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
  stack.use(installFakeEnvironment([planThread()]));
  stack.use(answerRpc(WS_METHODS.plansSubscribe, () => updates));
  stack.use(
    answerRpc(WS_METHODS.plansStart, (input: PlanStartInput) => {
      started.push(input);
      return options.refuse
        ? Effect.fail(new ChiefError({ reason: "plan-changed", detail: "server text" }))
        : Effect.succeed(planState());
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

it("gives a dispatch plan card the estimate in place of its own Approve", async () => {
  const card = {
    id: "card-1",
    kind: "dispatch.plan",
    threadId,
    placement: { type: "time", at: "2026-03-17T19:12:31.000Z" },
    updatedAt: "2026-03-17T19:12:31.000Z",
    actions: [{ id: "approve", label: "Approve", type: "message", message: "Go" }],
    data: {
      task: "search",
      specPath: "/repo/.claude/plans/search.md",
      dir: "/repo",
      status: "draft",
      wave: { current: 0, total: 1 },
      phases: ["Index the messages", "Results on the web", "Final check"].map((name, index) => ({
        id: String(index + 1),
        name,
        wave: 1,
        tier: "standard",
        status: "pending",
        risk: false,
      })),
      initiative: null,
      part: null,
    },
  } as const;
  await using _app = await openPlan(planState(), { cards: [card] });

  // The plan message and the dispatch card both belong to the one plan.
  await expect.element(page.getByRole("region", { name: "Plan" })).toBeVisible();
  await expect
    .element(page.getByRole("region", { name: "Plan" }).getByText("$52", { exact: true }))
    .toBeVisible();
  await expect.element(page.getByRole("button", { name: "Approve" })).not.toBeInTheDocument();
});

it("goes back to the plan's text when the estimate goes away", async () => {
  await using app = await openPlan(
    planState({ estimate: { v: 1, type: "plan-estimate", likelyMinutes: 360 } }),
  );
  await shown("6 h").toBeVisible();

  app.push(planState({ estimate: null }));

  await shown("The plan in words.").toBeVisible();
});
