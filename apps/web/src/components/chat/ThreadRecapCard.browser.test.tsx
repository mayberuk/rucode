import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentThreadStructure } from "@t3tools/client-runtime/state/models";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ThreadRecapError, type ThreadRecap } from "@t3tools/contracts/threadRecap";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { Profiler } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { generateThreadRecap, openThreadRecap } from "~/state/threadRecap";
import { environmentThreadDetails } from "~/state/threads";
import { makeThreadFixture, makeThreadProjectionFixture } from "~/test-fixtures";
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

// Shell rows from the server carry no message bodies: latestVisibleMessage stays null.
function shell({ lastVisitedAt }: { lastVisitedAt: string | null }): EnvironmentThreadShell {
  const base = makeThreadFixture({
    environmentId: threadRef.environmentId,
    id: threadRef.threadId,
    branch: "thread-recap",
  });
  return {
    ...base,
    lastVisitedAt,
    latestUserMessageAt: before(3 * HOUR),
    latestRun: {
      runId: RunId.make("run-1"),
      status: "completed",
      requestedAt: before(3 * HOUR),
      startedAt: before(3 * HOUR),
      completedAt: before(2 * HOUR),
      assistantMessageId: null,
    },
    source: { ...base.source, latestVisibleMessage: null },
  };
}

function message(
  id: string,
  role: "user" | "assistant",
  fields: Partial<OrchestrationV2ConversationMessage> = {},
): OrchestrationV2ConversationMessage {
  const at = DateTime.makeUnsafe(before(3 * HOUR));
  return {
    id: MessageId.make(id),
    threadId: threadRef.threadId,
    runId: RunId.make("run-1"),
    nodeId: null,
    role,
    text: `${role} said something`,
    attachments: [],
    streaming: false,
    createdBy: "user",
    creationSource: "web",
    createdAt: at,
    updatedAt: at,
    ...fields,
  };
}

function detail(
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
): EnvironmentThreadStructure {
  return {
    environmentId: threadRef.environmentId,
    projection: { ...makeThreadProjectionFixture(), messages },
  };
}

const TWO_MESSAGES = [message("message-1", "user"), message("message-2", "assistant")];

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
  newestMessageAt: before(3 * HOUR),
  generatedAt: before(2 * HOUR),
};

type Reply = Effect.Effect<ThreadRecap, ThreadRecapError>;

function setup(lastVisitedAt: string | null) {
  const stack = new DisposableStack();
  const registry = stack.adopt(AtomRegistry.make(), (value) => value.dispose());
  state.shellAtom = Atom.make(shell({ lastVisitedAt }));
  const detailAtom = Atom.make<EnvironmentThreadStructure | null>(detail(TWO_MESSAGES)).pipe(
    Atom.keepAlive,
  );
  stack.use(
    vi.spyOn(environmentThreadDetails, "quietThreadAtom").mockImplementation((ref) => {
      expect(ref).toEqual(threadRef);
      return detailAtom;
    }),
  );
  const permitted = Atom.make(true);
  stack.use(
    vi.spyOn(generateThreadRecap, "permissionAtom").mockImplementation((environmentId) => {
      expect(environmentId).toBe(threadRef.environmentId);
      return permitted;
    }),
  );
  const calls: Array<PromiseWithResolvers<Reply>> = [];
  const run = stack.use(
    vi.spyOn(generateThreadRecap, "run").mockImplementation((commandRegistry, input) => {
      expect(commandRegistry).toBe(registry);
      expect(input).toEqual({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId },
      });
      const call = Promise.withResolvers<Reply>();
      calls.push(call);
      return Effect.flatten(Effect.promise(() => call.promise));
    }),
  );
  const setShell = (next: EnvironmentThreadShell) => act(() => registry.set(state.shellAtom, next));
  const setDetail = (next: EnvironmentThreadStructure | null) =>
    act(() => registry.set(detailAtom, next));
  const reopen = () =>
    act(async () => {
      openThreadRecap(registry, threadRef);
      await vi.advanceTimersByTimeAsync(0);
    });
  const reply = (value: Reply) =>
    act(async () => {
      calls.at(-1)!.resolve(value);
      await vi.advanceTimersByTimeAsync(0);
    });
  const commits = vi.fn();
  const ui = (
    <RegistryContext.Provider value={registry}>
      <Profiler id="thread-recap" onRender={commits}>
        <ThreadRecapCard threadRef={threadRef} gitCwd={null} />
      </Profiler>
    </RegistryContext.Provider>
  );
  return {
    ui,
    run,
    setShell,
    setDetail,
    reopen,
    reply,
    commits,
    [Symbol.dispose]: () => stack.dispose(),
  };
}

const recapButton = (screen: Screen) => screen.getByRole("button", { name: "Recap", exact: true });
const openRecap = async (screen: Screen) => {
  await clickWithFakeTimers(recapButton(screen));
  await act(() => vi.advanceTimersByTimeAsync(0));
};
const offerTitle = (screen: Screen) => screen.getByText("You were away 3 hours");
const updateButton = (screen: Screen) =>
  screen.getByRole("button", { name: "Update", exact: true });
const rewriteButton = (screen: Screen) => screen.getByRole("button", { name: "Write it again" });
const closeButton = (screen: Screen) => screen.getByRole("button", { name: "Close the recap" });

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

  await fixture.reply(Effect.succeed(recap));
  await expect.element(screen.getByText(recap.about)).toBeVisible();
  await expect.element(screen.getByText("The card is an attached composer banner.")).toBeVisible();
  await expect.element(screen.getByText("Whether mobile gets it now.")).toBeVisible();
  await expect.element(screen.getByText("You asked", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Wire the operation through contracts.")).toBeVisible();
  await expect.element(screen.getByText("Agent replied", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Added generateThreadRecap.")).toBeVisible();
  await expect
    .element(
      screen.getByText(
        "Written by Claude Haiku 5.5 from 40 of 212 messages. Earlier messages skipped.",
      ),
    )
    .toBeVisible();
  expect(screen.container.textContent).not.toContain("Writing a recap…");
  expect(fixture.run).toHaveBeenCalledTimes(1);
});

it("keeps a finished recap visible when messages land and updates it on reopening", async () => {
  using _clock = fakeTimers({ now: NOW });
  using fixture = setup(before(3 * HOUR));
  await using screen = await render(fixture.ui);
  await openRecap(screen);
  await fixture.reply(Effect.succeed(recap));
  await expect.element(screen.getByText(recap.about)).toBeVisible();

  const reply = message("message-3", "assistant", {
    createdAt: DateTime.makeUnsafe(before(HOUR)),
    streaming: true,
  });
  await fixture.setDetail(detail([...TWO_MESSAGES, reply]));
  await expect.element(screen.getByText(recap.about)).toBeVisible();
  await expect.element(screen.getByText("2h ago", { exact: true })).toBeVisible();
  await expect.element(rewriteButton(screen)).toBeEnabled();

  fixture.commits.mockClear();
  await fixture.setDetail(detail([...TWO_MESSAGES, { ...reply, text: "More streamed text" }]));
  expect(fixture.commits).not.toHaveBeenCalled();

  const finished = { ...reply, streaming: false };
  await fixture.setDetail(detail([...TWO_MESSAGES, finished]));
  expect(screen.getByText(recap.about).element()).toBeVisible();
  await expect
    .element(screen.getByText("2h ago, 1 new message since", { exact: true }))
    .toBeVisible();
  await expect.element(updateButton(screen)).toBeEnabled();
  await expect.element(rewriteButton(screen)).not.toBeInTheDocument();
  await expect
    .element(screen.getByText("The thread has new messages since this recap."))
    .not.toBeInTheDocument();

  const user = message("message-4", "user", {
    createdAt: DateTime.makeUnsafe(before(150 * MINUTE)),
  });
  await fixture.setDetail(detail([...TWO_MESSAGES, finished, user]));
  await expect
    .element(screen.getByText("2h ago, 2 new messages since", { exact: true }))
    .toBeVisible();
  expect(fixture.run).toHaveBeenCalledTimes(1);

  await clickWithFakeTimers(closeButton(screen));
  await fixture.reopen();
  expect(screen.getByRole("status").element().textContent).toBe("Updating with 2 new messages…");
  await expect.element(updateButton(screen)).toBeDisabled();
  await expect.element(screen.getByText(recap.about)).toBeVisible();
  await expect.element(screen.getByText("Writing a recap…")).not.toBeInTheDocument();
  expect(fixture.run).toHaveBeenCalledTimes(2);

  await clickWithFakeTimers(closeButton(screen));
  await fixture.reopen();
  expect(screen.getByRole("status").element().textContent).toBe("Updating with 2 new messages…");
  await expect.element(screen.getByText(recap.about)).toBeVisible();
  expect(fixture.run).toHaveBeenCalledTimes(2);

  await fixture.reply(
    Effect.succeed({
      ...recap,
      about: "Updated recap after the reply.",
      lastAsk: "",
      newestMessageId: "message-3",
      newestMessageAt: before(HOUR),
      generatedAt: before(0),
    }),
  );
  await expect.element(screen.getByText("Updated recap after the reply.")).toBeVisible();
  await expect.element(screen.getByText(recap.about)).not.toBeInTheDocument();
  await expect.element(screen.getByText("You asked", { exact: true })).not.toBeInTheDocument();
  expect(screen.getByRole("status").element().textContent).toBe("Recap updated");
  await expect.element(rewriteButton(screen)).toBeEnabled();
});

it("opens the cached recap before messages load and uses its generation time for an older server", async () => {
  using _clock = fakeTimers({ now: NOW });
  using fixture = setup(before(3 * HOUR));
  await using screen = await render(fixture.ui);

  await openRecap(screen);
  const { newestMessageAt: _newestMessageAt, ...legacyRecap } = recap;
  await fixture.reply(Effect.succeed(legacyRecap));
  await fixture.setDetail(null);
  await clickWithFakeTimers(closeButton(screen));
  await fixture.reopen();
  await expect.element(screen.getByText(recap.about)).toBeVisible();
  await expect.element(rewriteButton(screen)).toBeEnabled();
  expect(fixture.run).toHaveBeenCalledTimes(1);

  const older = message("message-3", "user", {
    createdAt: DateTime.makeUnsafe(before(150 * MINUTE)),
  });
  await fixture.setDetail(detail([...TWO_MESSAGES, older]));
  await clickWithFakeTimers(closeButton(screen));
  await fixture.reopen();
  await expect.element(rewriteButton(screen)).toBeEnabled();
  expect(fixture.run).toHaveBeenCalledTimes(1);

  const newer = message("message-4", "user", { createdAt: DateTime.makeUnsafe(before(HOUR)) });
  await fixture.setDetail(detail([...TWO_MESSAGES, older, newer]));
  await expect
    .element(screen.getByText("2h ago, 1 new message since", { exact: true }))
    .toBeVisible();
});

it.each([
  { reason: "failed", behind: true },
  { reason: "no-model", behind: false },
] as const)(
  "keeps the old text and retries after an update returns $reason",
  async ({ reason, behind }) => {
    using _clock = fakeTimers({ now: NOW });
    using fixture = setup(before(3 * HOUR));
    await using screen = await render(fixture.ui);

    await openRecap(screen);
    await fixture.reply(Effect.succeed(recap));
    if (behind) {
      const newer = message("message-3", "user", { createdAt: DateTime.makeUnsafe(before(HOUR)) });
      await fixture.setDetail(detail([...TWO_MESSAGES, newer]));
    }
    const retry = behind ? updateButton(screen) : rewriteButton(screen);
    const button = retry.element() as HTMLButtonElement;
    const announcer = screen.getByRole("status").element();
    expect(announcer.textContent).toBe("");
    button.focus();
    await clickWithFakeTimers(retry);
    const updating = behind ? "Updating with 1 new message…" : "Updating…";
    expect(screen.getByRole("status").element()).toBe(announcer);
    expect(announcer.textContent).toBe(updating);
    await expect.element(retry).toHaveAttribute("aria-disabled", "true");
    expect(button.disabled).toBe(false);
    expect(document.activeElement).toBe(button);
    await clickWithFakeTimers(retry);
    await expect.element(screen.getByText(recap.about)).toBeVisible();
    await expect.element(screen.getByText("Writing a recap…")).not.toBeInTheDocument();
    expect(fixture.run).toHaveBeenCalledTimes(2);

    await fixture.reply(Effect.fail(new ThreadRecapError({ reason, detail: "Update failed" })));
    const alert = screen.getByRole("alert").element();
    expect(alert.textContent).toBe(
      "Couldn't update. This is the recap from 2h ago." +
        (reason === "failed" ? "Update failed" : ""),
    );
    const announced = alert.textContent;
    await act(() => vi.advanceTimersByTimeAsync(HOUR));
    await expect
      .element(screen.getByText(behind ? "3h ago, 1 new message since" : "3h ago", { exact: true }))
      .toBeVisible();
    expect(alert.textContent).toBe(announced);
    expect(alert.closest('[data-slot="scroll-area-viewport"]')).toBeNull();
    if (reason === "failed") {
      await expect.element(screen.getByText("Update failed", { exact: true })).toBeVisible();
    } else {
      await expect.element(screen.getByText("Update failed")).not.toBeInTheDocument();
    }
    await expect.element(screen.getByText(recap.about)).toBeVisible();
    expect(alert.compareDocumentPosition(screen.getByText(recap.about).element())).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(announcer.textContent).toBe("");
    expect(document.activeElement).toBe(button);
    const settings = screen.getByRole("link", { name: "Choose a model in Settings" });
    if (reason === "no-model") {
      await expect.element(settings).toHaveAttribute("href", "/settings/providers");
    } else {
      await expect.element(settings).not.toBeInTheDocument();
    }
    await expect.element(retry).toBeEnabled();
    await clickWithFakeTimers(retry);
    expect(fixture.run).toHaveBeenCalledTimes(3);
    await fixture.reply(
      Effect.succeed({ ...recap, about: "Recap after a retry.", newestMessageAt: before(HOUR) }),
    );
    await expect.element(screen.getByText("Recap after a retry.")).toBeVisible();
    await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
    expect(announcer.textContent).toBe("Recap updated");
    expect(document.activeElement).toBe(rewriteButton(screen).element());
  },
);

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
