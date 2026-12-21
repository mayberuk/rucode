import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  MessageId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  ThreadRecapError,
  type ThreadRecap,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { generateThreadRecap } from "~/state/threadRecap";
import { makeThreadFixture } from "~/test-fixtures";
import { act, clickWithFakeTimers, fakeTimers, render, type Screen } from "../../../test/render";
import { ThreadRecapCard } from "./ThreadRecapCard";

const state = vi.hoisted(() => ({
  shellAtom: null as unknown as import("effect/reactivity").Atom.Writable<
    import("@t3tools/client-runtime/state/shell").EnvironmentThreadShell
  >,
}));

vi.mock(import("~/state/entities"), async (importOriginal) => {
  const { useAtomValue } = await import("@effect/atom-react");
  return {
    ...(await importOriginal()),
    useThreadShell: () => useAtomValue(state.shellAtom),
  };
});
vi.mock(import("~/hooks/useSettings"), async (importOriginal) => ({
  ...(await importOriginal()),
  useClientSettings: ((select: (settings: unknown) => unknown) =>
    select({ threadRecapOfferAfter: "1h", timestampFormat: "24-hour" })) as never,
}));

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const before = (ms: number) => new Date(NOW - ms).toISOString();

const threadRef = {
  environmentId: EnvironmentId.make("recap-env"),
  threadId: ThreadId.make("recap-thread"),
};

function shell({
  lastVisitedAt,
  latestMessageId = "message-2",
}: {
  lastVisitedAt: string | null;
  latestMessageId?: string;
}): EnvironmentThreadShell {
  const base = makeThreadFixture({
    environmentId: threadRef.environmentId,
    id: threadRef.threadId,
    branch: "thread-recap",
  });
  return {
    ...base,
    lastVisitedAt,
    latestRun: {
      runId: RunId.make("run-1"),
      status: "completed",
      requestedAt: before(3 * HOUR),
      startedAt: before(3 * HOUR),
      completedAt: before(2 * HOUR),
      assistantMessageId: null,
    },
    source: {
      ...base.source,
      latestVisibleMessage: {
        id: MessageId.make(latestMessageId),
        role: "assistant",
        text: "Added the server operation.",
        updatedAt: DateTime.makeUnsafe(before(2 * HOUR)),
      },
    },
  };
}

const recap: ThreadRecap = {
  about: "Adding a recap card above the composer.",
  decided: ["The card is an attached composer banner."],
  open: ["Whether mobile gets it now."],
  lastAsk: "Wire the operation through contracts.",
  lastReply: "Added generateThreadRecap.",
  newestMessageId: "message-2",
  includedMessageCount: 40,
  totalMessageCount: 212,
  modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-haiku-5-5" },
  generatedAt: before(0),
};

type Reply = Effect.Effect<ThreadRecap, ThreadRecapError>;

function setup(lastVisitedAt: string | null) {
  const stack = new DisposableStack();
  const registry = stack.adopt(AtomRegistry.make(), (value) => value.dispose());
  state.shellAtom = Atom.make(shell({ lastVisitedAt }));
  stack.use(vi.spyOn(generateThreadRecap, "permissionAtom").mockReturnValue(Atom.make(true)));
  const calls: Array<PromiseWithResolvers<Reply>> = [];
  const run = stack.use(
    vi.spyOn(generateThreadRecap, "run").mockImplementation(() => {
      const call = Promise.withResolvers<Reply>();
      calls.push(call);
      return Effect.flatten(Effect.promise(() => call.promise));
    }),
  );
  const setShell = (next: EnvironmentThreadShell) => act(() => registry.set(state.shellAtom, next));
  const reply = (value: Reply) =>
    act(async () => {
      calls.at(-1)!.resolve(value);
      await vi.advanceTimersByTimeAsync(0);
    });
  const ui = (
    <RegistryContext.Provider value={registry}>
      <ThreadRecapCard threadRef={threadRef} gitCwd={null} />
    </RegistryContext.Provider>
  );
  return { ui, run, setShell, reply, [Symbol.dispose]: () => stack.dispose() };
}

const recapButton = (screen: Screen) => screen.getByRole("button", { name: "Recap", exact: true });
const openRecap = async (screen: Screen) => {
  await clickWithFakeTimers(recapButton(screen));
  await act(() => vi.advanceTimersByTimeAsync(0));
};
const offerTitle = (screen: Screen) => screen.getByText("You were away 3 hours");

it("offers a recap on a thread last visited 3 hours ago, and keeps it when the visit tracker catches up", async () => {
  using _clock = fakeTimers({ now: NOW });
  using fixture = setup(before(3 * HOUR));
  await using screen = await render(fixture.ui);

  await expect.element(offerTitle(screen)).toBeVisible();
  await expect.element(screen.getByText("a run finished since")).toBeVisible();
  await expect.element(recapButton(screen)).toBeVisible();

  await fixture.setShell(shell({ lastVisitedAt: before(0) }));
  await expect.element(offerTitle(screen)).toBeVisible();
  expect(fixture.run).not.toHaveBeenCalled();
});

it("offers nothing on a thread last visited 10 minutes ago", async () => {
  using _clock = fakeTimers({ now: NOW });
  using fixture = setup(before(10 * MINUTE));
  await using screen = await render(fixture.ui);

  await expect.element(screen.getByText("thread-recap")).not.toBeInTheDocument();
  expect(screen.container.querySelector('[aria-label="Thread recap"]')).toBeNull();
});

it("writes the recap once, showing the facts and a skeleton until it arrives, then the summary and its counts", async () => {
  using _clock = fakeTimers({ now: NOW });
  using fixture = setup(before(3 * HOUR));
  await using screen = await render(fixture.ui);

  await openRecap(screen);
  await expect.element(screen.getByText("Writing a recap…")).toBeVisible();
  await expect.element(screen.getByText("thread-recap")).toBeVisible();
  await expect.element(screen.getByText("Last run finished 2h ago")).toBeVisible();
  expect(fixture.run).toHaveBeenCalledTimes(1);
  expect(fixture.run.mock.calls[0]![1]).toEqual({
    environmentId: threadRef.environmentId,
    input: { threadId: threadRef.threadId },
  });

  await fixture.reply(Effect.succeed(recap));
  await expect.element(screen.getByText(recap.about)).toBeVisible();
  await expect.element(screen.getByText("The card is an attached composer banner.")).toBeVisible();
  await expect.element(screen.getByText("Whether mobile gets it now.")).toBeVisible();
  await expect
    .element(
      screen.getByText(
        "Written by Claude Haiku 5.5 from the first message and the last 39 of 212. Earlier messages skipped.",
      ),
    )
    .toBeVisible();
  expect(screen.container.textContent).not.toContain("Writing a recap…");
  expect(fixture.run).toHaveBeenCalledTimes(1);

  await fixture.setShell(shell({ lastVisitedAt: before(0), latestMessageId: "message-3" }));
  await expect
    .element(screen.getByText("The thread has new messages since this recap."))
    .toBeVisible();
  expect(screen.container.textContent).not.toContain(recap.about);
});

it("keeps the facts and links to model settings when no text model is available", async () => {
  using _clock = fakeTimers({ now: NOW });
  using fixture = setup(before(3 * HOUR));
  await using screen = await render(fixture.ui);

  await openRecap(screen);
  await fixture.reply(
    Effect.fail(new ThreadRecapError({ reason: "no-model", detail: "nothing configured" })),
  );
  await expect
    .element(screen.getByText("Couldn't write a recap: no text model is available."))
    .toBeVisible();
  await expect
    .element(screen.getByRole("link", { name: "Choose a model in Settings" }))
    .toHaveAttribute("href", "/settings/providers");
  await expect.element(screen.getByText("thread-recap")).toBeVisible();
});

it("says there is nothing to recap on an empty thread, without Try again", async () => {
  using _clock = fakeTimers({ now: NOW });
  using fixture = setup(before(3 * HOUR));
  await using screen = await render(fixture.ui);

  await openRecap(screen);
  await fixture.reply(Effect.fail(new ThreadRecapError({ reason: "no-messages", detail: "" })));
  await expect.element(screen.getByText("There's nothing to recap yet.")).toBeVisible();
  await expect.element(screen.getByText("thread-recap")).toBeVisible();
  expect(page.getByRole("button", { name: "Try again" }).elements()).toHaveLength(0);
});

it("ends a request that never settles in the failed state with Try again once the timeout passes", async () => {
  using _clock = fakeTimers({ now: NOW });
  using fixture = setup(before(3 * HOUR));
  await using screen = await render(fixture.ui);

  await openRecap(screen);
  await act(() => vi.advanceTimersByTimeAsync(199_000));
  expect(screen.container.textContent).toContain("Writing a recap…");

  await act(() => vi.advanceTimersByTimeAsync(1_000));
  expect(screen.container.textContent).toContain("Couldn't write a recap.");
  expect(screen.container.textContent).toContain("The model didn't answer in time.");
  expect(screen.container.textContent).not.toContain("Writing a recap…");

  await clickWithFakeTimers(screen.getByRole("button", { name: "Try again" }));
  expect(fixture.run).toHaveBeenCalledTimes(2);
});
