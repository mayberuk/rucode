import { RegistryContext } from "@effect/atom-react";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { PluginCardError, type PluginInitiativeBoard } from "@t3tools/contracts/pluginCards";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { ToastProvider } from "~/components/ui/toast";
import * as pluginCardsRpc from "~/rpc/pluginCards";
import { act, clickWithFakeTimers, fakeTimers, render } from "../../../test/render";
import { InitiativeBoard } from "./board/InitiativeBoard";
import type { InitiativeBoardView } from "./liveAtoms";
import type { InitiativeNeedsYouItem } from "./liveStateIndex";
import { board, decision, environmentId, now, part, wave } from "../../../test/boardPageHarness";

import "~/index.css";

vi.mock(import("~/rpc/pluginCards"), { spy: true });

function anotherDecision(): InitiativeNeedsYouItem {
  return decision({
    cardId: "dispatch.decision:alpha#decision-b",
    decisionId: "decision-b",
    question: "Continue receipts?",
    part: "part-b",
    threadId: ThreadId.make("thread-b"),
    options: [{ key: "keep", label: "Keep receipts", recommended: true }],
  });
}

type AnswerResult = ReturnType<typeof pluginCardsRpc.answerPluginDecision.run>;

function setup({ canAnswer = true }: { canAnswer?: boolean } = {}) {
  const stack = new DisposableStack();
  const registry = stack.adopt(AtomRegistry.make(), (value) => value.dispose());
  stack.use(
    vi
      .spyOn(pluginCardsRpc.answerPluginDecision, "permissionAtom")
      .mockReturnValue(Atom.make(canAnswer)),
  );
  const calls: Array<PromiseWithResolvers<AnswerResult>> = [];
  const answer = stack.use(
    vi.spyOn(pluginCardsRpc.answerPluginDecision, "run").mockImplementation(() => {
      const call = Promise.withResolvers<AnswerResult>();
      calls.push(call);
      return Effect.flatten(Effect.promise(() => call.promise));
    }),
  );

  const ui = (
    items: ReadonlyArray<InitiativeNeedsYouItem>,
    time = now,
    showBoard = true,
    extra: Pick<Partial<PluginInitiativeBoard>, "headline"> & {
      status?: InitiativeBoardView["status"];
    } = {},
  ) => (
    <RegistryContext.Provider value={registry}>
      <ToastProvider>
        {showBoard ? (
          <InitiativeBoard
            environmentId={environmentId}
            view={{
              ...board(
                {
                  waves: [
                    wave(1, "Checkout", "active", [
                      part("part-a", { title: "Checkout retries" }),
                      part("part-b", { title: "Receipt history" }),
                    ]),
                  ],
                  needsYou: items,
                  ...(extra.headline ? { headline: extra.headline } : {}),
                },
                extra.status,
              ),
              needsYou: items,
            }}
            now={time}
          />
        ) : null}
      </ToastProvider>
    </RegistryContext.Provider>
  );

  return { ui, answer, calls, [Symbol.dispose]: () => stack.dispose() };
}

it("lists the primary option last in every decision row", async () => {
  using env = setup();
  const leading = decision();
  const trailing = decision({
    cardId: "dispatch.decision:alpha#decision-b",
    question: "Continue receipts?",
    options: [
      { key: "pause", label: "Pause receipts", recommended: false },
      { key: "keep", label: "Keep receipts", recommended: true },
    ],
  });
  await using screen = await render(env.ui([leading, trailing]));
  const buttons = screen.getByRole("region", { name: "Needs you" }).getByRole("button").all();
  expect(buttons.map((button) => button.element().textContent)).toStrictEqual([
    "Skip checkout",
    "Keep checkout",
    "Pause receipts",
    "Keep receipts",
  ]);
});

it("words the headline from the decisions still unanswered, then falls back to the board's next headline", async () => {
  using env = setup();
  const headline = { kind: "needs-you", decisions: 2, part: "part-a" } as const;
  await using screen = await render(
    env.ui([decision(), anotherDecision()], now, true, { headline }),
  );
  using _timers = fakeTimers();
  const group = screen.getByRole("region", { name: "Needs you" });
  const toast = page.getByRole("region", { name: "Notifications" });
  await expect
    .element(
      screen.getByText("2 decisions need your answer, the oldest from Checkout retries.", {
        exact: true,
      }),
    )
    .toBeVisible();

  await group.getByRole("button", { name: "Keep checkout" }).click();
  await expect
    .element(
      screen.getByText("A decision from Receipt history needs your answer.", { exact: true }),
    )
    .toBeVisible();

  // The first answer's toast now covers this row's right edge, so a pointer click is intercepted.
  await clickWithFakeTimers(group.getByRole("button", { name: "Keep receipts" }));
  await expect
    .element(screen.getByText("Waiting for the next wave to open.", { exact: true }))
    .toBeVisible();
  await expect.element(screen.getByText(/0 decisions/)).not.toBeInTheDocument();

  await toast.getByRole("button", { name: "Undo" }).first().click();
  await expect.element(screen.getByText(/^A decision from .* needs your answer\.$/)).toBeVisible();
});

it("turns answering off while the board is paused", async () => {
  using env = setup();
  await using screen = await render(env.ui([decision()], now, true, { status: "unavailable" }));
  const group = screen.getByRole("region", { name: "Needs you" });
  await expect.element(group.getByRole("button", { name: "Keep checkout" })).toBeDisabled();
  await expect.element(group.getByRole("button", { name: "Skip checkout" })).toBeDisabled();
  await screen.rerender(env.ui([decision()]));
  await expect.element(group.getByRole("button", { name: "Keep checkout" })).toBeEnabled();
});

it("keeps a part waiting until its last decision is answered and restores it on undo", async () => {
  using env = setup();
  await using screen = await render(env.ui([decision(), { ...anotherDecision(), part: "part-a" }]));
  using _timers = fakeTimers();
  const waiting = screen.getByRole("img", { name: "2 parts: 1 waiting on you, 1 not started" });
  const clear = screen.getByRole("img", { name: "2 parts: 2 not started" });
  await expect.element(waiting).toBeVisible();
  await clickWithFakeTimers(screen.getByRole("button", { name: "Keep checkout" }));
  await expect.element(waiting).toBeVisible();
  await clickWithFakeTimers(screen.getByRole("button", { name: "Keep receipts" }));
  await expect.element(waiting).not.toBeInTheDocument();
  await expect.element(clear).toBeVisible();
  await clickWithFakeTimers(page.getByRole("button", { name: "Undo" }).last());
  await expect.element(waiting).toBeVisible();
  await expect.element(clear).not.toBeInTheDocument();
});

it.each([
  { refresh: "still open", resolved: false, label: "2 parts: 1 waiting on you, 1 not started" },
  { refresh: "resolved", resolved: true, label: "2 parts: 2 not started" },
])(
  "shows waiting for an unconfirmed answer before the board refreshes as $refresh",
  async ({ resolved, label }) => {
    using env = setup();
    const item = decision();
    await using screen = await render(env.ui([item]));
    using _timers = fakeTimers();
    const waiting = screen.getByRole("img", { name: "2 parts: 1 waiting on you, 1 not started" });
    await expect.element(waiting).toBeVisible();
    await clickWithFakeTimers(screen.getByRole("button", { name: "Keep checkout" }));
    await act(() => vi.advanceTimersByTime(6000));
    await expect.element(screen.getByRole("img", { name: "2 parts: 2 not started" })).toBeVisible();
    await screen.rerender(env.ui([item], now, true, { status: "unavailable" }));
    await expect.element(waiting).toBeVisible();
    await screen.rerender(env.ui(resolved ? [] : [item]));
    await expect.element(screen.getByRole("img", { name: label })).toBeVisible();
    const answer = screen.getByRole("button", { name: "Keep checkout" });
    await expect.element(answer).not.toBeInTheDocument();
    await act(() => env.calls[0]!.resolve(Effect.interrupt));
    await expect.element(screen.getByRole("img", { name: label })).toBeVisible();
    if (!resolved) {
      await expect.element(answer).toBeVisible();
      await clickWithFakeTimers(answer);
      await expect
        .element(screen.getByRole("img", { name: "2 parts: 2 not started" }))
        .toBeVisible();
    }
  },
);

it.each([
  ["2026-11-21T09:04:00Z", "Checkout retries · Continues with Skip checkout in 2 minutes"],
  ["2026-11-21T09:05:00Z", "Checkout retries · Continues with Skip checkout in 1 minute"],
  ["2026-11-21T09:05:59Z", "Checkout retries · Continues with Skip checkout in 1 minute"],
  ["2026-11-21T09:06:00Z", "Checkout retries · Continuing with Skip checkout"],
  ["2026-11-21T09:06:01Z", "Checkout retries · Continuing with Skip checkout"],
])("lists the open decision with the correct countdown at %s", async (time, detail) => {
  using env = setup();
  await using screen = await render(
    env.ui([decision({ applyAfter: "2026-11-21T09:06:00Z", defaultKey: "skip" })], time),
  );
  const group = screen.getByRole("region", { name: "Needs you" });
  await expect.element(group.getByText("1", { exact: true })).toBeVisible();
  await expect.element(group.getByText("Continue checkout?")).toBeVisible();
  await expect.element(group.getByText(detail, { exact: true })).toBeVisible();
  await expect
    .element(group.getByRole("button", { name: "Keep checkout" }))
    .toHaveClass("border-primary");
  await expect
    .element(group.getByRole("button", { name: "Skip checkout" }))
    .toHaveClass("border-control-outline");
});

it.each([
  { applyAfter: null, defaultKey: "skip" },
  { applyAfter: "2026-11-21T09:06:00Z", defaultKey: null },
  { applyAfter: "2026-11-21T09:06:00Z", defaultKey: "unknown" },
])(
  "omits the countdown without a deadline and a matching default option ($applyAfter, $defaultKey)",
  async (overrides) => {
    using env = setup();
    await using screen = await render(env.ui([decision(overrides)]));
    const group = screen.getByRole("region", { name: "Needs you" });
    await expect.element(group.getByText("Checkout retries", { exact: true })).toBeVisible();
    await expect.element(group.getByText(/Continues|Continuing/)).not.toBeInTheDocument();
  },
);

it("shows the question without buttons or a countdown when there are no options", async () => {
  using env = setup();
  await using screen = await render(
    env.ui([decision({ options: [], applyAfter: "2026-11-21T09:06:00Z", defaultKey: "skip" })]),
  );
  const group = screen.getByRole("region", { name: "Needs you" });
  await expect.element(group.getByText("Continue checkout?")).toBeVisible();
  await expect.element(group.getByText("Checkout retries", { exact: true })).toBeVisible();
  await expect.element(group.getByRole("button")).not.toBeInTheDocument();
});

it("undoes only the picked decision and never sends it", async () => {
  using env = setup();
  await using screen = await render(env.ui([decision(), anotherDecision()]));
  using _timers = fakeTimers();
  const group = screen.getByRole("region", { name: "Needs you" });
  const question = group.getByText("Continue checkout?");
  await expect.element(group.getByText("2", { exact: true })).toBeVisible();

  await group.getByRole("button", { name: "Keep checkout" }).click();
  await expect.element(question).not.toBeInTheDocument();
  await expect.element(group.getByText("Continue receipts?")).toBeVisible();
  await expect.element(group.getByText("1", { exact: true })).toBeVisible();
  const toast = page.getByRole("region", { name: "Notifications" });
  await expect.element(toast.getByText("Answered: Keep checkout")).toBeVisible();
  await expect.element(toast.getByText("Continue checkout?")).toBeVisible();
  expect(env.answer).not.toHaveBeenCalled();

  const undo = toast.getByRole("button", { name: "Undo" });
  await expect.element(undo).toHaveClass("border-control-outline");
  await undo.click();
  await expect.element(question).toBeVisible();
  await expect.element(group.getByText("2", { exact: true })).toBeVisible();
  await act(() => vi.advanceTimersByTime(6000));
  expect(env.answer).not.toHaveBeenCalled();
});

it("sends only after the six-second window and keeps the decision hidden through success", async () => {
  using env = setup();
  const item = decision();
  await using screen = await render(env.ui([item]));
  using _timers = fakeTimers();
  const group = screen.getByRole("region", { name: "Needs you" });

  await clickWithFakeTimers(screen.getByRole("button", { name: "Skip checkout" }));
  await act(() => vi.advanceTimersByTime(5999));
  expect(env.answer).not.toHaveBeenCalled();
  await act(() => vi.advanceTimersByTime(1));
  expect(env.answer).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
    environmentId,
    input: {
      threadId: ThreadId.make("thread-a"),
      cardId: "dispatch.decision:alpha#decision-a",
      optionKey: "skip",
    },
  });
  await expect.element(group).not.toBeInTheDocument();

  await screen.rerender(env.ui([{ ...item }]));
  await expect.element(group).not.toBeInTheDocument();
  await act(() => env.calls[0]!.resolve(Effect.succeed({ delivery: "started" })));
  await expect.element(group).not.toBeInTheDocument();
  await screen.rerender(env.ui([]));
  await expect.element(group).not.toBeInTheDocument();
  expect(env.answer).toHaveBeenCalledTimes(1);
});

it("sends once when dismissed without Undo after leaving the board", async () => {
  using env = setup();
  await using screen = await render(env.ui([decision()]));
  using _timers = fakeTimers();

  await screen.getByRole("button", { name: "Keep checkout" }).click();
  await screen.rerender(env.ui([], now, false));
  await page.getByRole("button", { name: "Dismiss notification" }).click();
  expect(env.answer).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
    environmentId,
    input: {
      threadId: ThreadId.make("thread-a"),
      cardId: "dispatch.decision:alpha#decision-a",
      optionKey: "keep",
    },
  });
  await act(() => env.calls[0]!.resolve(Effect.succeed({ delivery: "started" })));
  await act(() => vi.advanceTimersByTime(6000));
  expect(env.answer).toHaveBeenCalledTimes(1);
});

it.each([
  {
    result: Effect.fail(new PluginCardError({ reason: "dp-failed" })),
    description: "Couldn't record your answer.",
    latest: "still open",
  },
  {
    result: Effect.interrupt,
    description: "Check the decision in its chat.",
    latest: "answered",
  },
] satisfies ReadonlyArray<{ result: AnswerResult; description: string; latest: string }>)(
  "restores a failed answer and reflects a decision that is $latest on the next update",
  async ({ result, description, latest }) => {
    using env = setup();
    const item = decision();
    await using screen = await render(env.ui([item]));
    using _timers = fakeTimers();
    const group = screen.getByRole("region", { name: "Needs you" });

    await clickWithFakeTimers(screen.getByRole("button", { name: "Keep checkout" }));
    await act(() => vi.advanceTimersByTime(6000));
    await expect.element(group).not.toBeInTheDocument();

    await act(() => env.calls[0]!.resolve(result));
    await expect.element(group.getByRole("button", { name: "Keep checkout" })).toBeVisible();
    const toast = page.getByRole("region", { name: "Notifications" });
    await expect.element(toast.getByText("Couldn't confirm your answer was sent")).toBeVisible();
    await expect.element(toast.getByText(description, { exact: true })).toBeVisible();

    if (latest === "still open") {
      await screen.rerender(env.ui([{ ...item, question: "Keep checkout retries?" }]));
      await expect.element(group.getByText("Keep checkout retries?")).toBeVisible();
      await expect.element(group.getByText("1", { exact: true })).toBeVisible();
    } else {
      await screen.rerender(env.ui([]));
      await expect.element(group).not.toBeInTheDocument();
    }
  },
);

it("settles two answers independently when their results arrive in reverse order", async () => {
  using env = setup();
  await using screen = await render(env.ui([decision(), anotherDecision()]));
  using _timers = fakeTimers();
  const group = screen.getByRole("region", { name: "Needs you" });

  await clickWithFakeTimers(group.getByRole("button", { name: "Keep checkout" }));
  await clickWithFakeTimers(group.getByRole("button", { name: "Keep receipts" }));
  await act(() => vi.advanceTimersByTime(6000));
  expect(env.answer).toHaveBeenCalledTimes(2);
  expect(env.answer).toHaveBeenNthCalledWith(2, expect.anything(), {
    environmentId,
    input: {
      threadId: ThreadId.make("thread-b"),
      cardId: "dispatch.decision:alpha#decision-b",
      optionKey: "keep",
    },
  });

  await act(() => env.calls[1]!.resolve(Effect.succeed({ delivery: "started" })));
  await expect.element(group).not.toBeInTheDocument();
  await act(() =>
    env.calls[0]!.resolve(Effect.fail(new PluginCardError({ reason: "decision-closed" }))),
  );
  await expect.element(group.getByText("Continue checkout?")).toBeVisible();
  await expect.element(group.getByText("Continue receipts?")).not.toBeInTheDocument();
  await expect.element(group.getByText("1", { exact: true })).toBeVisible();
});

it.each(["outward", "always-ask"] as const)(
  "offers the chat for a decision with %s protection",
  async (protection) => {
    using env = setup();
    await using screen = await render(env.ui([decision({ protection, answerableInPlace: false })]));
    const group = screen.getByRole("region", { name: "Needs you" });
    await expect
      .element(
        group.getByText("Checkout retries · Asks for confirmation in its chat", { exact: true }),
      )
      .toBeVisible();
    await expect
      .element(group.getByRole("link", { name: "Open chat" }))
      .toHaveAttribute("href", "/env-a/thread-a");
    await expect.element(group.getByRole("button")).not.toBeInTheDocument();
  },
);

it("points back to the decision source when the chat is unknown", async () => {
  using env = setup();
  await using screen = await render(
    env.ui([decision({ threadId: null, answerableInPlace: false })]),
  );
  const group = screen.getByRole("region", { name: "Needs you" });
  await expect.element(group.getByText("Answer it where it was asked")).toBeVisible();
  await expect.element(group.getByRole("button")).not.toBeInTheDocument();
  await expect.element(group.getByRole("link")).not.toBeInTheDocument();
});

it("offers the chat when the connection lacks answer permission", async () => {
  using env = setup({ canAnswer: false });
  await using screen = await render(env.ui([decision()]));
  const group = screen.getByRole("region", { name: "Needs you" });
  await expect
    .element(group.getByRole("link", { name: "Open chat" }))
    .toHaveAttribute("href", "/env-a/thread-a");
  await expect.element(group.getByRole("button")).not.toBeInTheDocument();
  await expect.element(group.getByText(/Asks for confirmation/)).not.toBeInTheDocument();
});

it("shows no Needs you group when there are no decisions", async () => {
  using env = setup();
  await using screen = await render(env.ui([]));
  await expect
    .element(screen.getByRole("heading", { level: 2, name: "Waiting for the next wave to open." }))
    .toBeVisible();
  await expect.element(screen.getByRole("region", { name: "Needs you" })).not.toBeInTheDocument();
});
